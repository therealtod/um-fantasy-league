// `npm test`. Pins matchProblems, the check that stops a half-rendered match page from
// passing for a successful scrape -- AGENTS.md's "don't relax either check".

import { test } from "node:test";
import assert from "node:assert/strict";
import { matchProblems } from "./scrape-match.mjs";

function side(heroName, isWinner) {
  return { heroName, playerLabel: null, health: isWinner ? 5 : 0, isWinner, hasAdvantage: false };
}

/** A whole 2-1 series: side A wins games 1 and 3. */
function wholeMatch() {
  return {
    sideA: { playerLabel: "mystic_owl", score: 2, picks: ["Medusa", "Sinbad"], bans: [] },
    sideB: { playerLabel: "immortal", score: 1, picks: ["Alice", "Achilles"], bans: [] },
    games: [
      { gameIndex: 1, mapName: "Marmoreal", sideA: side("Medusa", true), sideB: side("Alice", false) },
      { gameIndex: 2, mapName: "Sarpedon", sideA: side("Sinbad", false), sideB: side("Achilles", true) },
      { gameIndex: 3, mapName: "Heorot", sideA: side("Medusa", true), sideB: side("Achilles", false) },
    ],
  };
}

test("a whole match has no problems", () => {
  assert.deepEqual(matchProblems(wholeMatch()), []);
});

test("a side with no player name or picks is incomplete", () => {
  const match = wholeMatch();
  match.sideB.playerLabel = null;
  match.sideB.picks = [];
  assert.deepEqual(matchProblems(match), ["side B has no player name", "side B has no picks"]);
});

test("a missing score is named", () => {
  const match = wholeMatch();
  match.sideA.score = null;
  assert.deepEqual(matchProblems(match), ["the score is missing"]);
});

test("fewer games than the score implies is named, once", () => {
  const match = wholeMatch();
  match.games.pop();
  assert.deepEqual(matchProblems(match), ["2 games read for a 2-1 score"]);
});

test("a duplicated game card is named", () => {
  const match = wholeMatch();
  match.games.push(match.games[2]);
  assert.deepEqual(matchProblems(match), ["4 games read for a 2-1 score"]);
});

test("a match with no games at all is incomplete, whatever its score", () => {
  const match = wholeMatch();
  match.sideA.score = 0;
  match.sideB.score = 0;
  match.games = [];
  assert.deepEqual(matchProblems(match), ["0 games read for a 0-0 score"]);
});

test("a game with a hero missing is named", () => {
  const match = wholeMatch();
  match.games[1].sideA.heroName = null;
  match.games[1].sideB = null;
  assert.deepEqual(matchProblems(match), [
    "game 2 has no hero for side A or side B",
    "game 2 has no winner",
  ]);
});

test("a game with no winner or two winners is named", () => {
  const noWinner = wholeMatch();
  noWinner.games[0].sideA.isWinner = false;
  assert.deepEqual(matchProblems(noWinner), ["game 1 has no winner"]);

  const twoWinners = wholeMatch();
  twoWinners.games[0].sideB.isWinner = true;
  assert.deepEqual(matchProblems(twoWinners), ["game 1 has two winners"]);
});

test("games won that disagree with the score are named", () => {
  const match = wholeMatch();
  match.games[2].sideA.isWinner = false;
  match.games[2].sideB.isWinner = true;
  assert.deepEqual(matchProblems(match), ["the games read are won 1-2, the score says 2-1"]);
});
