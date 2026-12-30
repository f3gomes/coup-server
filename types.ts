import type { Namespace, Server } from "socket.io";
import type { CardNames } from "./utilities/constants";

export type Influence = (typeof CardNames)[keyof typeof CardNames];

export type ActionName =
  | "income"
  | "foreign_aid"
  | "coup"
  | "tax"
  | "assassinate"
  | "exchange"
  | "steal";

export type CounterActionName =
  | "block_foreign_aid"
  | "block_steal"
  | "block_assassinate";

/** Player as received from the lobby when the game starts. */
export interface LobbyPlayer {
  name: string;
  socketID: string;
  isReady?: boolean;
  chosen?: unknown;
}

/** Player during a game. */
export interface Player {
  name: string;
  socketID: string;
  money: number;
  influences: Influence[];
  isDead: boolean;
  color: string;
}

/** Player as sent to a client; the cards of the other players are null. */
export type ExportedPlayer = Omit<Player, "socketID" | "influences"> & {
  influences: (Influence | null)[];
};

/** Connection registered in a namespace; `player` is the chosen name. */
export interface Connection {
  player: string;
  socket_id: string;
  isReady: boolean;
}

export interface PartyMember {
  name: string;
  socketID: string;
  isReady: boolean;
}

export interface Action {
  action: ActionName;
  source: string;
  target?: string | null;
}

export interface CounterAction {
  counterAction: CounterActionName;
  claim: Influence;
  source?: string;
}

export interface RevealRequest {
  action: Action;
  counterAction: CounterAction | null;
  challengee: string;
  challenger: string;
  isBlock: boolean;
}

interface RevealDecisionBase {
  revealedCard: Influence;
  prevAction: Action;
  challengee: string;
  challenger: string;
}

export type RevealDecision = RevealDecisionBase &
  (
    | { isBlock: true; counterAction: CounterAction }
    | { isBlock: false; counterAction: CounterAction | null }
  );

export interface ClientToServerEvents {
  setName: (name: string) => void;
  setReady: (isReady: boolean) => void;
  startGameSignal: (players: LobbyPlayer[]) => void;

  "g-playAgain": () => void;
  "g-deductCoins": (res: { source: string; amount: number }) => void;
  "g-actionDecision": (res: { action: Action }) => void;
  "g-challengeDecision": (res: {
    isChallenging: boolean;
    action: Action;
    challengee: string;
    challenger: string;
  }) => void;
  "g-blockChallengeDecision": (res: {
    isChallenging: boolean;
    prevAction: Action;
    counterAction: CounterAction;
    challengee: string;
    challenger: string;
  }) => void;
  "g-blockDecision": (res: {
    isBlocking: boolean;
    action: Action;
    prevAction: Action;
    counterAction: CounterAction;
    blocker: string;
    blockee: string;
  }) => void;
  "g-revealDecision": (res: RevealDecision) => void;
  "g-chooseInfluenceDecision": (res: {
    playerName: string;
    influence: Influence;
  }) => void;
  "g-chooseExchangeDecision": (res: {
    playerName: string;
    kept: Influence[];
    putBack: Influence[];
  }) => void;
}

export interface ServerToClientEvents {
  partyUpdate: (partyMembers: PartyMember[]) => void;
  joinFailed: (
    reason: "game_already_started" | "party_full" | "name_taken"
  ) => void;
  joinSuccess: (socketID: string) => void;
  leader: () => void;
  leaderDisconnect: (reason: "leader_disconnected") => void;
  readyConfirm: () => void;
  startGame: () => void;

  "g-addLog": (message: string) => void;
  "g-updatePlayers": (players: ExportedPlayer[]) => void;
  "g-updateCurrentPlayer": (name: string) => void;
  "g-gameOver": (winner: string | null) => void;
  "g-chooseAction": () => void;
  "g-chooseInfluence": () => void;
  "g-chooseReveal": (res: RevealRequest) => void;
  "g-openExchange": (drawTwo: Influence[]) => void;
  "g-openChallenge": (action: Action) => void;
  "g-openBlock": (action: Action) => void;
  "g-openBlockChallenge": (res: {
    counterAction: CounterAction;
    prevAction: Action;
  }) => void;
  "g-closeChallenge": () => void;
  "g-closeBlock": () => void;
  "g-closeBlockChallenge": () => void;
}

export type GameServer = Server<ClientToServerEvents, ServerToClientEvents>;
export type GameNamespace = Namespace<
  ClientToServerEvents,
  ServerToClientEvents
>;
