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
  CounterActionName,
  GameNamespace,
  Influence,
  LobbyPlayer,
  Player,
  RevealRequest,
} from "../types";
import * as constants from "../utilities/constants";
import * as gameUtils from "./utils";

const COUP_COST = 7;
const ASSASSINATE_COST = 3;
/** With this much money the only action allowed is the coup. */
const FORCED_COUP_MONEY = 10;

/** Action, or block of an action, waiting for the other players. */
interface PendingVote {
  action: Action;
  /** Set when the vote is about blocking the action. */
  counterAction: (CounterAction & { source: string }) | null;
  /** Names of the players that have not answered yet. */
  voters: Set<string>;
}

function isSameAction(received: Action | undefined, action: Action): boolean {
  return (
    received?.action === action.action &&
    received.source === action.source &&
    (received.target ?? null) === (action.target ?? null)
  );
}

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
  /** Whether the current player still has to choose an action. */
  isActionOpen = false;
  /** Coins the current player has already paid for the action. */
  paidCoins = 0;
  pendingVote: PendingVote | null = null;
  pendingReveal: RevealRequest | null = null;
  /** Names of the players that still have to choose an influence to lose. */
  pendingInfluenceLosses = new Set<string>();
  pendingExchange: { source: string; drawn: Influence[] } | null = null;
  isPlayAgainOpen = false;
  aliveCount = 0;

  constructor(players: LobbyPlayer[], gameSocket: GameNamespace) {
    this.nameSocketMap = gameUtils.buildNameSocketMap(players);
    this.nameIndexMap = gameUtils.buildNameIndexMap(players);
    this.players = gameUtils.buildPlayers(players);
    this.gameSocket = gameSocket;
    this.deck = gameUtils.buildDeck();
  }

  resetGame(startingPlayer = 0): void {
    this.currentPlayer = startingPlayer;
    this.isActionOpen = false;
    this.paidCoins = 0;
    this.pendingVote = null;
    this.pendingReveal = null;
    this.pendingInfluenceLosses.clear();
    this.pendingExchange = null;
    this.aliveCount = this.players.length;
    this.deck = gameUtils.buildDeck();
    this.players.forEach((x) => {
      x.money = 2;
      x.influences = [this.drawCard(), this.drawCard()];
      x.isDead = false;
    });
  }

  /**
   * The clients only send decisions. Who sent it is known by the socket, and
   * everything else is checked against the state kept here: decisions that do
   * not fit what the server is waiting for are ignored.
   */
  listen(): void {
    this.players.forEach((player) => {
      const socket = this.gameSocket.sockets.get(player.socketID)!;

      socket.on("g-playAgain", () => {
        if (!this.isPlayAgainOpen) return;

        const connected = this.players.filter((x) =>
          this.gameSocket.sockets.has(x.socketID)
        );
        if (connected.length < 2) {
          this.addLog("Não há jogadores suficientes. Crie outra sala.");
          return;
        }

        this.players = connected;
        this.nameIndexMap = gameUtils.buildNameIndexMap(connected);
        this.isPlayAgainOpen = false;
        this.resetGame(Math.floor(Math.random() * this.players.length));
        this.updatePlayers();
        this.playTurn();
      });

      socket.on("disconnect", () => this.removePlayer(player));

      // Sent when the player picks a paid action, before choosing the target
      socket.on("g-deductCoins", (res) => {
        const amount = res?.amount;
        if (
          !this.isTurnOf(player) ||
          this.paidCoins > 0 ||
          (amount !== COUP_COST && amount !== ASSASSINATE_COST) ||
          amount > player.money ||
          (amount !== COUP_COST && player.money >= FORCED_COUP_MONEY)
        ) {
          return;
        }

        this.paidCoins = amount;
        player.money -= amount;
        this.updatePlayers();
      });

      socket.on("g-actionDecision", (res) => {
        if (!this.isTurnOf(player)) return;

        const action = this.parseAction(player, res?.action);
        if (!action) {
          this.retryAction(player);
          return;
        }

        this.isActionOpen = false;
        const { isChallengeable, blockableBy } = this.actions[action.action];
        if (isChallengeable || blockableBy.length > 0) {
          this.openActionVote(action);
        } else {
          this.applyAction(action);
        }
      });

      socket.on("g-challengeDecision", (res) => {
        const vote = this.pendingVote;
        if (
          !vote?.voters.has(player.name) ||
          vote.counterAction ||
          !this.actions[vote.action.action].isChallengeable ||
          !isSameAction(res?.action, vote.action)
        ) {
          return;
        }

        if (res.isChallenging) {
          this.closeVote();
          this.addLog(`${player.name} contestou ${vote.action.source}`);
          this.reveal(vote.action, null, vote.action.source, player.name);
        } else {
          this.acceptVote(player);
        }
      });

      socket.on("g-blockChallengeDecision", (res) => {
        const vote = this.pendingVote;
        if (!vote?.voters.has(player.name) || !vote.counterAction) return;

        if (res?.isChallenging) {
          const blocker = vote.counterAction.source;
          this.closeVote();
          this.addLog(`${player.name} contestou o bloqueio de ${blocker}`);
          this.reveal(vote.action, vote.counterAction, blocker, player.name);
        } else {
          this.acceptVote(player);
        }
      });

      socket.on("g-blockDecision", (res) => {
        const vote = this.pendingVote;
        if (
          !vote?.voters.has(player.name) ||
          vote.counterAction ||
          !this.canBlock(player, vote.action) ||
          !isSameAction(
            res?.isBlocking ? res.prevAction : res?.action,
            vote.action
          )
        ) {
          return;
        }

        if (res.isBlocking) {
          const claim = this.actions[vote.action.action].blockableBy.find(
            (x) => x === res.counterAction?.claim
          );
          if (!claim) return;

          this.closeVote();
          this.addLog(`${player.name} bloqueou ${vote.action.source}`);
          this.openBlockVote(vote.action, {
            counterAction: `block_${vote.action.action}` as CounterActionName,
            claim,
            source: player.name,
          });
        } else {
          this.acceptVote(player);
        }
      });

      socket.on("g-revealDecision", (res) => {
        const request = this.pendingReveal;
        if (request?.challengee !== player.name) return;

        const revealedCard = res?.revealedCard;
        if (!player.influences.includes(revealedCard)) {
          this.gameSocket.to(player.socketID).emit("g-chooseReveal", request);
          return;
        }

        this.pendingReveal = null;
        if (request.counterAction) {
          this.resolveBlockReveal(revealedCard, request, request.counterAction);
        } else {
          this.resolveActionReveal(revealedCard, request);
        }
      });

      socket.on("g-chooseInfluenceDecision", (res) => {
        if (!this.pendingInfluenceLosses.has(player.name)) return;

        const influence = res?.influence;
        if (!player.influences.includes(influence)) {
          this.gameSocket.to(player.socketID).emit("g-chooseInfluence");
          return;
        }

        this.addLog(`${player.name} perdeu a carta ${influence}`);
        this.returnToDeck(this.nameIndexMap[player.name], influence);
        this.pendingInfluenceLosses.delete(player.name);
        this.nextTurn();
      });

      socket.on("g-chooseExchangeDecision", (res) => {
        const exchange = this.pendingExchange;
        if (exchange?.source !== player.name) return;

        const kept = res?.kept;
        const putBack = gameUtils.subtractCards(
          [...player.influences, ...exchange.drawn],
          kept
        );
        if (!putBack || kept.length !== player.influences.length) {
          this.gameSocket
            .to(player.socketID)
            .emit("g-openExchange", exchange.drawn);
          return;
        }

        player.influences = [...kept];
        this.deck = gameUtils.shuffleArray([...this.deck, ...putBack]);
        this.pendingExchange = null;
        this.nextTurn();
      });
    });
  }

  /** Takes a player that disconnected out of the game, whatever the moment. */
  removePlayer(player: Player): void {
    if (player.isDead || this.isPlayAgainOpen) return;

    const { name } = player;
    if (this.isTurnOf(player)) this.isActionOpen = false;
    this.pendingInfluenceLosses.delete(name);
    this.deck.push(...player.influences);
    player.influences = [];
    if (this.pendingExchange?.source === name) {
      this.deck.push(...this.pendingExchange.drawn);
      this.pendingExchange = null;
    }
    this.deck = gameUtils.shuffleArray(this.deck);

    this.eliminatePlayers();
    if (this.aliveCount <= 1) {
      this.endGame();
      return;
    }
    this.updatePlayers();

    const vote = this.pendingVote;
    if (vote) {
      const { action, counterAction } = vote;
      if ([action.source, action.target, counterAction?.source].includes(name)) {
        this.closeVote();
        this.dropMove(name, action);
      } else {
        this.acceptVote(player);
      }
    } else if (this.pendingReveal?.challengee === name) {
      const { action } = this.pendingReveal;
      this.pendingReveal = null;
      this.dropMove(name, action);
    } else if (!this.isActionOpen) {
      this.nextTurn();
    }
  }

  /** Settles an action when its source, target or blocker has left. */
  dropMove(name: string, action: Action): void {
    if (action.source === name) {
      this.nextTurn();
    } else if (action.target === name) {
      this.addMoney(action.source, this.paidCoins);
      this.nextTurn();
    } else {
      // Only the block is gone, so the action goes on
      this.applyAction(action);
    }
  }

  isTurnOf(player: Player): boolean {
    return this.isActionOpen && this.players[this.currentPlayer] === player;
  }

  /**
   * Builds the action from what the client sent. Returns null when the player
   * cannot do it: unknown action, invalid target or not paid for.
   */
  parseAction(player: Player, received: Action | undefined): Action | null {
    const name = received?.action;
    if (typeof name !== "string" || !Object.hasOwn(this.actions, name)) {
      return null;
    }

    const cost =
      name === "coup" ? COUP_COST : name === "assassinate" ? ASSASSINATE_COST : 0;
    if (this.paidCoins !== cost) return null;
    if (name !== "coup" && player.money + cost >= FORCED_COUP_MONEY) return null;

    if (name !== "coup" && name !== "assassinate" && name !== "steal") {
      return { action: name, target: null, source: player.name };
    }
    const target = this.findPlayer(received?.target);
    if (!target || target.isDead || target === player) return null;
    return { action: name, target: target.name, source: player.name };
  }

  /** Refunds what was paid and asks for the action again. */
  retryAction(player: Player): void {
    player.money += this.paidCoins;
    this.paidCoins = 0;
    this.updatePlayers();
    this.gameSocket.to(player.socketID).emit("g-chooseAction");
  }

  /** Anyone can block foreign aid; the other actions, only their target. */
  canBlock(player: Player, action: Action): boolean {
    return (
      this.actions[action.action].blockableBy.length > 0 &&
      (action.action === "foreign_aid" || action.target === player.name)
    );
  }

  /** Counts a player that accepted; the last one settles the vote. */
  acceptVote(player: Player): void {
    const vote = this.pendingVote;
    if (!vote) return;

    vote.voters.delete(player.name);
    if (vote.voters.size > 0) return;

    this.closeVote();
    if (vote.counterAction) {
      this.nextTurn();
    } else {
      this.applyAction(vote.action);
    }
  }

  /** Resolves the card revealed by a player whose block was challenged. */
  resolveBlockReveal(
    revealedCard: Influence,
    request: RevealRequest,
    { counterAction }: CounterAction
  ): void {
    const { action, challengee, challenger } = request;

    if (this.counterActions[counterAction].influences.includes(revealedCard)) {
      this.addLog(`${challenger} falhou em contestar o bloqueio de ${challengee}`);
      this.replaceInfluence(this.nameIndexMap[challengee], revealedCard);
      this.updatePlayers();
      this.openChooseInfluence(challenger);
      this.nextTurn();
    } else {
      this.loseChallenge(revealedCard, request);
      this.applyAction(action);
    }
  }

  /** Resolves the card revealed by a player whose action was challenged. */
  resolveActionReveal(revealedCard: Influence, request: RevealRequest): void {
    const { action, challengee, challenger } = request;
    const challengerIndex = this.nameIndexMap[challenger];

    if (revealedCard === this.actions[action.action].influence) {
      this.addLog(`${challenger} falhou em contestar ${challengee}`);
      this.replaceInfluence(this.nameIndexMap[challengee], revealedCard);

      // Wrongly challenging your own assassination costs both influences
      if (
        revealedCard === "assassin" &&
        action.target === challenger &&
        this.players[challengerIndex].influences.length === 2
      ) {
        this.returnToDeck(
          challengerIndex,
          this.players[challengerIndex].influences[0]
        );
      }
      this.updatePlayers();
      this.openChooseInfluence(challenger);
      this.applyAction(action);
    } else {
      this.loseChallenge(revealedCard, request);
      this.nextTurn();
    }
  }

  /** The challengee was bluffing and loses the revealed card. */
  loseChallenge(
    revealedCard: Influence,
    { challengee, challenger }: RevealRequest
  ): void {
    this.addLog(`${challenger} contestou ${challengee}`);
    this.addLog(`${challengee} perdeu a carta ${revealedCard}`);
    this.returnToDeck(this.nameIndexMap[challengee], revealedCard);
    // The challengee may have to choose another card to lose right after this
    this.updatePlayers();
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
    // Happens when the player has left in the meantime
    if (!this.findPlayer(name)?.influences.length) return;

    this.pendingInfluenceLosses.add(name);
    this.gameSocket.to(this.nameSocketMap[name]).emit("g-chooseInfluence");
  }

  updatePlayers(): void {
    this.players.forEach((x) => {
      this.gameSocket
        .to(x.socketID)
        .emit("g-updatePlayers", gameUtils.exportPlayers(this.players, x));
    });
  }

  reveal(
    action: Action,
    counterAction: CounterAction | null,
    challengee: string,
    challenger: string
  ): void {
    this.pendingReveal = {
      action,
      counterAction,
      challengee,
      challenger,
      isBlock: counterAction !== null,
    };
    this.gameSocket
      .to(this.nameSocketMap[challengee])
      .emit("g-chooseReveal", this.pendingReveal);
  }

  closeVote(): void {
    this.pendingVote = null;
    this.gameSocket.emit("g-closeChallenge");
    this.gameSocket.emit("g-closeBlock");
    this.gameSocket.emit("g-closeBlockChallenge");
  }

  /** Everyone alive votes, except the player whose move is being voted. */
  getVoters(except: string): Set<string> {
    return new Set(
      this.players
        .filter((x) => !x.isDead && x.name !== except)
        .map((x) => x.name)
    );
  }

  openActionVote(action: Action): void {
    this.pendingVote = {
      action,
      counterAction: null,
      voters: this.getVoters(action.source),
    };
    if (action.action === "foreign_aid") {
      this.gameSocket.emit("g-openBlock", action);
      return;
    }

    const target = this.findPlayer(action.target);
    if (target && this.canBlock(target, action)) {
      this.gameSocket.to(target.socketID).emit("g-openBlock", action);
    }
    this.gameSocket.emit("g-openChallenge", action);
  }

  openBlockVote(
    prevAction: Action,
    counterAction: CounterAction & { source: string }
  ): void {
    this.pendingVote = {
      action: prevAction,
      counterAction,
      voters: this.getVoters(counterAction.source),
    };
    this.gameSocket.emit("g-openBlockChallenge", { counterAction, prevAction });
  }

  applyAction(action: Action): void {
    const { action: execute, target, source } = action;
    // The source may have left while a block was being challenged
    if (this.findPlayer(source)?.isDead) {
      this.nextTurn();
      return;
    }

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
        this.pendingExchange = { source, drawn: drawTwo };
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
    if (
      this.pendingVote ||
      this.pendingReveal ||
      this.pendingInfluenceLosses.size > 0 ||
      this.pendingExchange
    ) {
      return;
    }

    this.eliminatePlayers();
    if (this.aliveCount <= 1) {
      this.endGame();
      return;
    }

    this.updatePlayers();
    do {
      this.currentPlayer = (this.currentPlayer + 1) % this.players.length;
    } while (this.players[this.currentPlayer].isDead);
    this.playTurn();
  }

  /** Takes out the players that have no influences left. */
  eliminatePlayers(): void {
    this.players.forEach((x) => {
      if (x.influences.length === 0 && !x.isDead) {
        this.addLog(`${x.name} está fora!`);
        this.aliveCount -= 1;
        x.isDead = true;
        x.money = 0;
      }
    });
  }

  /** Ends the game, even if decisions were still pending. */
  endGame(): void {
    if (this.pendingVote) this.closeVote();
    if (this.pendingExchange) {
      this.deck.push(...this.pendingExchange.drawn);
      this.pendingExchange = null;
    }
    this.isActionOpen = false;
    this.pendingReveal = null;
    this.pendingInfluenceLosses.clear();
    this.isPlayAgainOpen = true;
    this.updatePlayers();
    this.gameSocket.emit(
      "g-gameOver",
      this.players.find((x) => !x.isDead)?.name ?? null
    );
  }

  playTurn(): void {
    const { name, socketID } = this.players[this.currentPlayer];
    this.isActionOpen = true;
    this.paidCoins = 0;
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
