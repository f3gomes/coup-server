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

import type { ExportedPlayer, Influence, LobbyPlayer, Player } from "../types";
import { CardNames } from "../utilities/constants";

const COPIES_PER_CARD = 3;

export function buildDeck(): Influence[] {
  return Object.values(CardNames)
    .flatMap((card) => Array<Influence>(COPIES_PER_CARD).fill(card))
    .map((value) => ({ value, sort: Math.random() }))
    .sort((a, b) => a.sort - b.sort)
    .map(({ value }) => value);
}

/** Shuffles the array in place and returns it. */
export function shuffleArray<T>(arr: T[]): T[] {
  for (let i = 0; i < arr.length * 2; i++) {
    const one = i % arr.length;
    const two = Math.floor(Math.random() * arr.length);
    [arr[one], arr[two]] = [arr[two], arr[one]];
  }
  return arr;
}

/**
 * Returns the cards left after removing the others, or null when they are not
 * a list of cards contained in the first one.
 */
export function subtractCards(
  cards: Influence[],
  removed: Influence[] | undefined
): Influence[] | null {
  if (!Array.isArray(removed)) return null;

  const left = [...cards];
  for (const card of removed) {
    const i = left.indexOf(card);
    if (i === -1) return null;
    left.splice(i, 1);
  }
  return left;
}

export function buildNameSocketMap(
  players: LobbyPlayer[]
): Record<string, string> {
  return Object.fromEntries(players.map((x) => [x.name, x.socketID]));
}

export function buildNameIndexMap(
  players: LobbyPlayer[]
): Record<string, number> {
  return Object.fromEntries(players.map((x, index) => [x.name, index]));
}

export function buildPlayers(players: LobbyPlayer[]): Player[] {
  const colors = shuffleArray([
    "#73C373",
    "#DD6C75",
    "#8C6CE6",
    "#CB8F8F",
    "#3c5173",
    "#F72464",
    "#144cff",
  ]);

  // chosen and isReady only matter in the lobby
  const gamePlayers = players.map(({ chosen, isReady, ...player }) => ({
    ...player,
    money: 2,
    influences: [],
    isDead: false,
    color: colors.pop()!, // the party is limited to 6 players
  }));
  console.log(gamePlayers);
  return gamePlayers;
}

/** Players as seen by one of them: only the number of cards of the others. */
export function exportPlayers(
  players: Player[],
  viewer: Player
): ExportedPlayer[] {
  return players.map(({ socketID, influences, ...player }) => ({
    ...player,
    influences:
      socketID === viewer.socketID ? influences : influences.map(() => null),
  }));
}
