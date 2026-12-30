/**
 * MIT License

Copyright (c) 2020 Ethan Chen

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
 */

import type {
  Action,
  CounterAction,
  GameNamespace,
  Influence,
  LobbyPlayer,
  Player,
  RevealDecision,
} from "../types";
import * as constants from "../utilities/constants";
import * as gameUtils from "./utils";

export class CoupGame {
  nameSocketMap: Record<string, string>;
  nameIndexMap: Record<string, number>;
  players: Player[];
  gameSocket: GameNamespace;
  currentPlayer = 0;
  deck: Influence[];
  winner = "";
  actions = constants.Actions;
  counterActions = constants.CounterActions;
  isChallengeBlockOpen = false;
  isRevealOpen = false;
  /** Names of the players that still have to choose an influence to lose. */
  pendingInfluenceLosses = new Set<string>();
  isExchangeOpen = false;
  isPlayAgainOpen = false;
  aliveCount = 0;
  votes = 0;

  constructor(players: LobbyPlayer[], gameSocket: GameNamespace) {
    this.nameSocketMap = gameUtils.buildNameSocketMap(players);
    this.nameIndexMap = gameUtils.buildNameIndexMap(players);
    this.players = gameUtils.buildPlayers(players);
    this.gameSocket = gameSocket;
    this.deck = gameUtils.buildDeck();
  }

  resetGame(startingPlayer = 0): void {
    this.currentPlayer = startingPlayer;
    this.isChallengeBlockOpen = false;
    this.isRevealOpen = false;
    this.pendingInfluenceLosses.clear();
    this.isExchangeOpen = false;
    this.aliveCount = this.players.length;
    this.votes = 0;
    this.deck = gameUtils.buildDeck();
    this.players.forEach((x) => {
      x.money = 2;
      x.influences = [this.drawCard(), this.drawCard()];
      x.isDead = false;
    });
  }

  listen(): void {
    this.players.forEach((x) => {
      const socket = this.gameSocket.sockets.get(x.socketID)!;

      socket.on("g-playAgain", () => {
        if (!this.isPlayAgainOpen) return;

        this.isPlayAgainOpen = false;
        this.resetGame(Math.floor(Math.random() * this.players.length));
        this.updatePlayers();
        this.playTurn();
      });

      socket.on("g-deductCoins", (res) => {
        const sourceIndex = this.nameIndexMap[res.source];
        this.players[sourceIndex].money -= res.amount;
        this.updatePlayers();
      });

      socket.on("g-actionDecision", (res) => {
        const { isChallengeable, blockableBy } =
          this.actions[res.action.action];

        if (isChallengeable) {
          this.openChallenge(res.action, blockableBy.length > 0);
        } else if (res.action.action === "foreign_aid") {
          this.isChallengeBlockOpen = true;
          this.gameSocket.emit("g-openBlock", res.action);
        } else {
          this.applyAction(res.action);
        }
      });

      socket.on("g-challengeDecision", (res) => {
        if (!this.isChallengeBlockOpen) return;

        if (res.isChallenging) {
          this.closeChallenge();
          this.addLog(`${res.challenger} contestou ${res.challengee}`);
          this.reveal(res.action, null, res.challengee, res.challenger, false);
        } else if (this.isLastVote()) {
          this.closeChallenge();
          this.applyAction(res.action);
        } else {
          this.votes += 1;
        }
      });

      socket.on("g-blockChallengeDecision", (res) => {
        if (!this.isChallengeBlockOpen) return;

        if (res.isChallenging) {
          this.closeChallenge();
          this.addLog(
            `${res.challenger} contestou o bloqueio de ${res.challengee}`
          );
          this.reveal(
            res.prevAction,
            res.counterAction,
            res.challengee,
            res.challenger,
            true
          );
        } else if (this.isLastVote()) {
          this.closeChallenge();
          this.nextTurn();
        } else {
          this.votes += 1;
        }
      });

      socket.on("g-blockDecision", (res) => {
        if (!this.isChallengeBlockOpen) return;

        if (res.isBlocking) {
          this.closeChallenge();
          this.addLog(`${res.blocker} bloqueou ${res.blockee}`);
          this.openBlockChallenge(
            res.counterAction,
            res.blockee,
            res.prevAction
          );
        } else if (this.isLastVote()) {
          this.closeChallenge();
          this.applyAction(res.action);
        } else {
          this.votes += 1;
        }
      });

      socket.on("g-revealDecision", (res) => {
        if (!this.isRevealOpen) return;

        this.isRevealOpen = false;
        if (res.isBlock) {
          this.resolveBlockReveal(res);
        } else {
          this.resolveActionReveal(res);
        }
      });

      socket.on("g-chooseInfluenceDecision", (res) => {
        if (!this.pendingInfluenceLosses.has(res.playerName)) return;

        const playerIndex = this.nameIndexMap[res.playerName];
        this.addLog(`${res.playerName} perdeu a carta ${res.influence}`);
        this.returnToDeck(playerIndex, res.influence);
        this.pendingInfluenceLosses.delete(res.playerName);
        this.nextTurn();
      });

      socket.on("g-chooseExchangeDecision", (res) => {
        if (!this.isExchangeOpen) return;

        const playerIndex = this.nameIndexMap[res.playerName];
        this.players[playerIndex].influences = res.kept;
        this.deck.push(res.putBack[0], res.putBack[1]);
        this.deck = gameUtils.shuffleArray(this.deck);
        this.isExchangeOpen = false;
        this.nextTurn();
      });
    });
  }

  /** Resolves the card revealed by a player whose block was challenged. */
  resolveBlockReveal(res: Extract<RevealDecision, { isBlock: true }>): void {
    const { revealedCard, counterAction, challengee, challenger } = res;
    const challengeeIndex = this.nameIndexMap[challengee];
    const isBlockProven =
      revealedCard === counterAction.claim ||
      (counterAction.counterAction === "block_steal" &&
        (revealedCard === "ambassador" || revealedCard === "captain"));

    if (isBlockProven) {
      this.addLog(`${challenger} falhou em contestar o bloqueio de ${challengee}`);
      this.replaceInfluence(challengeeIndex, revealedCard);
      this.updatePlayers();
      this.openChooseInfluence(challenger);
      this.nextTurn();
    } else {
      this.loseChallenge(res);
      this.applyAction(res.prevAction);
    }
  }

  /** Resolves the card revealed by a player whose action was challenged. */
  resolveActionReveal(res: RevealDecision): void {
    const { revealedCard, prevAction, challengee, challenger } = res;
    const challengeeIndex = this.nameIndexMap[challengee];
    const challengerIndex = this.nameIndexMap[challenger];

    if (revealedCard === this.actions[prevAction.action].influence) {
      this.addLog(`${challenger} falhou em contestar ${challengee}`);
      this.replaceInfluence(challengeeIndex, revealedCard);

      // Wrongly challenging your own assassination costs both influences
      if (
        revealedCard === "assassin" &&
        prevAction.target === challenger &&
        this.players[challengerIndex].influences.length === 2
      ) {
        this.returnToDeck(
          challengerIndex,
          this.players[challengerIndex].influences[0]
        );
      }
      this.updatePlayers();
      this.openChooseInfluence(challenger);
      this.applyAction(prevAction);
    } else {
      this.loseChallenge(res);
      this.nextTurn();
    }
  }

  /** The challengee was bluffing and loses the revealed card. */
  loseChallenge({ revealedCard, challengee, challenger }: RevealDecision): void {
    this.addLog(`${challenger} contestou ${challengee}`);
    this.addLog(`${challengee} perdeu a carta ${revealedCard}`);
    this.returnToDeck(this.nameIndexMap[challengee], revealedCard);
  }

  drawCard(): Influence {
    return this.deck.pop()!;
  }

  /**
   * Moves a player's influence back to the deck and shuffles it.
   * Returns false when the player does not have that influence.
   */
  returnToDeck(playerIndex: number, influence: Influence): boolean {
    const { influences } = this.players[playerIndex];
    const i = influences.indexOf(influence);
    if (i === -1) return false;

    this.deck.push(influences[i]);
    this.deck = gameUtils.shuffleArray(this.deck);
    influences.splice(i, 1);
    return true;
  }

  /** Swaps a revealed influence for a new card from the deck. */
  replaceInfluence(playerIndex: number, influence: Influence): void {
    if (this.returnToDeck(playerIndex, influence)) {
      this.players[playerIndex].influences.push(this.drawCard());
    }
  }

  /** Everyone but the acting player votes, hence aliveCount - 1. */
  isLastVote(): boolean {
    return this.votes + 1 === this.aliveCount - 1;
  }

  addLog(message: string): void {
    this.gameSocket.emit("g-addLog", message);
  }

  findPlayer(name: string | null | undefined): Player | undefined {
    return this.players.find((x) => x.name === name);
  }

  addMoney(name: string, amount: number): void {
    const player = this.findPlayer(name);
    if (player) player.money += amount;
  }

  openChooseInfluence(name: string): void {
    if (this.pendingInfluenceLosses.has(name)) return;

    this.pendingInfluenceLosses.add(name);
    this.gameSocket.to(this.nameSocketMap[name]).emit("g-chooseInfluence");
  }

  updatePlayers(): void {
    this.gameSocket.emit(
      "g-updatePlayers",
      gameUtils.exportPlayers(this.players)
    );
  }

  reveal(
    action: Action,
    counterAction: CounterAction | null,
    challengee: string,
    challenger: string,
    isBlock: boolean
  ): void {
    this.isRevealOpen = true;
    this.gameSocket.to(this.nameSocketMap[challengee]).emit("g-chooseReveal", {
      action,
      counterAction,
      challengee,
      challenger,
      isBlock,
    });
  }

  closeChallenge(): void {
    this.isChallengeBlockOpen = false;
    this.votes = 0;
    this.gameSocket.emit("g-closeChallenge");
    this.gameSocket.emit("g-closeBlock");
    this.gameSocket.emit("g-closeBlockChallenge");
  }

  openChallenge(action: Action, isBlockable: boolean): void {
    this.isChallengeBlockOpen = true;
    if (isBlockable && action.target != null) {
      const target = this.findPlayer(action.target) ?? this.players[0];
      this.gameSocket.to(target.socketID).emit("g-openBlock", action);
    }
    this.gameSocket.emit("g-openChallenge", action);
  }

  openBlockChallenge(
    counterAction: CounterAction,
    blockee: string,
    prevAction: Action
  ): void {
    this.isChallengeBlockOpen = true;
    this.gameSocket.emit("g-openBlockChallenge", { counterAction, prevAction });
  }

  applyAction(action: Action): void {
    const { action: execute, target, source } = action;
    const logTarget = target ? ` em ${target}` : "";
    this.addLog(`${source} usou ${execute}${logTarget}`);

    switch (execute) {
      case "income":
        this.addMoney(source, 1);
        this.nextTurn();
        break;
      case "foreign_aid":
        this.addMoney(source, 2);
        this.nextTurn();
        break;
      case "tax":
        this.addMoney(source, 3);
        this.nextTurn();
        break;
      case "coup":
      case "assassinate": {
        const targetPlayer = this.findPlayer(target);
        // The target may have just lost the last influence in a challenge
        if (targetPlayer && targetPlayer.influences.length > 0) {
          this.openChooseInfluence(targetPlayer.name);
        } else {
          this.nextTurn();
        }
        break;
      }
      case "exchange": {
        const drawTwo = [this.drawCard(), this.drawCard()];
        this.isExchangeOpen = true;
        this.gameSocket
          .to(this.nameSocketMap[source])
          .emit("g-openExchange", drawTwo);
        break;
      }
      case "steal": {
        const targetMoney = this.findPlayer(target)?.money ?? 0;
        const stolen = Math.max(0, Math.min(targetMoney, 2));
        if (target) this.addMoney(target, -stolen);
        this.addMoney(source, stolen);
        this.nextTurn();
        break;
      }
      default:
        console.log("ERROR ACTION NOT FOUND");
    }
  }

  nextTurn(): void {
    console.log(
      !this.isChallengeBlockOpen,
      this.pendingInfluenceLosses.size === 0,
      !this.isExchangeOpen,
      !this.isRevealOpen
    );
    if (
      this.isChallengeBlockOpen ||
      this.pendingInfluenceLosses.size > 0 ||
      this.isExchangeOpen ||
      this.isRevealOpen
    ) {
      return;
    }

    this.players.forEach((x) => {
      console.log(x.influences);
      if (x.influences.length === 0 && !x.isDead) {
        this.addLog(`${x.name} está fora!`);
        this.aliveCount -= 1;
        x.isDead = true;
        x.money = 0;
      }
    });
    this.updatePlayers();

    if (this.aliveCount === 1) {
      const winner =
        this.players.findLast((x) => x.influences.length > 0)?.name ?? null;
      this.isPlayAgainOpen = true;
      this.gameSocket.emit("g-gameOver", winner);
    } else {
      do {
        this.currentPlayer = (this.currentPlayer + 1) % this.players.length;
      } while (this.players[this.currentPlayer].isDead);
      this.playTurn();
    }
  }

  playTurn(): void {
    const { name, socketID } = this.players[this.currentPlayer];
    this.gameSocket.emit("g-updateCurrentPlayer", name);
    console.log(socketID);
    this.gameSocket.to(socketID).emit("g-chooseAction");
  }

  onChooseAction(action: Action): void {
    console.log("action", action);
  }

  start(): void {
    this.resetGame();
    this.listen();
    this.updatePlayers();
    console.log("Game has started");
    this.playTurn();
  }
}
