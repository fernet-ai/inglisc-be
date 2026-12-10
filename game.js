const crypto = require('node:crypto');

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const fail = (status, code, message) => { throw new ApiError(status, code, message); };
const id = () => crypto.randomBytes(16).toString('hex');
const token = () => crypto.randomBytes(32).toString('base64url');
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const key = (s) => s.normalize('NFKC').toLowerCase();
const WORD_PAIRS = require('./word-pairs.json').pairs;
const dictionaryPairs = new Set(WORD_PAIRS.map(([prompt, translation]) => `${key(prompt)}\u0000${key(translation)}`));
const translationsByPrompt = new Map();
for (const [prompt, translation] of WORD_PAIRS) {
  const promptKey = key(prompt);
  if (!translationsByPrompt.has(promptKey)) translationsByPrompt.set(promptKey, new Set());
  translationsByPrompt.get(promptKey).add(key(translation));
}
const isDictionaryPair = (prompt, translation) => dictionaryPairs.has(`${key(prompt)}\u0000${key(translation)}`);
const botTranslations = [...new Map(WORD_PAIRS.map(([, translation]) => [key(translation), translation])).values()];
const BOT_DIFFICULTIES = new Set(['facile', 'medio', 'difficile']);
const botSkill = { facile: 0.4, medio: 0.67, difficile: 0.9 };
const TIE_BREAK_DURATION_MS = 60 * 1000;
const TIE_BREAK_CARD_COUNT = 300;
const tieBreakBotProfile = {
  facile: { answers: 14, accuracy: 0.55 },
  medio: { answers: 23, accuracy: 0.72 },
  difficile: { answers: 34, accuracy: 0.86 },
};

function text(value, name, max) {
  if (typeof value !== 'string') fail(400, 'INVALID_INPUT', `${name} must be a string.`);
  const result = value.normalize('NFKC').trim();
  if (!result || result.length > max || /[\p{Cc}\p{Cf}]/u.test(result)) {
    fail(400, 'INVALID_INPUT', `${name} must contain 1–${max} characters and no control characters.`);
  }
  return result;
}

function bodyFields(body, fields) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some((field) => !fields.includes(field))) {
    fail(400, 'INVALID_INPUT', 'Invalid request body.');
  }
}

function shuffle(items) {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function createStore({ ttlMs = 24 * 60 * 60 * 1000, now = Date.now, random = Math.random, state, messageStore } = {}) {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error('Invalid lobby TTL');
  const rooms = new Map(state?.rooms || []);
  let coffeeCount = state?.coffeeCount || 0;
  const messages = [];
  const inbox = messageStore || {
    count: () => messages.length,
    add: message => messages.push(message),
    list: () => [...messages],
    delete: messageId => {
      const index = messages.findIndex(message => message.id === messageId);
      if (index !== -1) messages.splice(index, 1);
      return index !== -1;
    },
  };
  function sweep() {
    const time = now();
    for (const [code, room] of rooms) if (time - room.lastActive >= ttlMs) rooms.delete(code);
  }
  function get(code) {
    sweep();
    const room = rooms.get(typeof code === 'string' ? code.toUpperCase() : '');
    if (!room) fail(404, 'ROOM_NOT_FOUND', 'Room not found or expired.');
    return room;
  }
  function makePlayer(nickname) { return { id: id(), token: token(), nickname, isBot: false, score: 0, lastSeen: now(), miniGameWon: false, hintUsed: false, hintedOptionId: null }; }
  function create(body) {
    bodyFields(body, ['nickname', 'roundCount']);
    const nickname = text(body.nickname, 'nickname', 30);
    const roundCount = body.roundCount === undefined ? 3 : body.roundCount;
    if (!Number.isInteger(roundCount) || ![3, 6, 9, 12].includes(roundCount)) {
      fail(400, 'INVALID_INPUT', 'roundCount must be 3, 6, 9 or 12.');
    }
    sweep();
    let code;
    do { code = Array.from({ length: 6 }, () => alphabet[crypto.randomInt(alphabet.length)]).join(''); } while (rooms.has(code));
    const player = makePlayer(nickname);
    const room = { code, creatorNickname: nickname, players: [player], hostId: player.id, roundCount, phase: 'waiting', rev: 1, lastActive: now(), game: null, lastEvent: null, miniGameWinners: new Set() };
    rooms.set(code, room);
    return { room, player };
  }
  function join(room, body) {
    bodyFields(body, ['nickname']);
    const nickname = text(body.nickname, 'nickname', 30);
    if (room.phase !== 'waiting') fail(409, 'INVALID_PHASE', 'Joining is only allowed in the lobby.');
    if (room.players.some((p) => key(p.nickname) === key(nickname))) fail(409, 'NICKNAME_TAKEN', 'Nickname is already in use.');
    if (room.players.length >= 3) fail(409, 'ROOM_FULL', 'Room is full.');
    const player = makePlayer(nickname);
    room.players.push(player);
    changed(room);
    return player;
  }
  function addBot(room, player) {
    phase(room, 'waiting'); host(room, player);
    if (room.players.length >= 3) fail(409, 'ROOM_FULL', 'Room is full.');
    let number = 1;
    while (room.players.some((candidate) => key(candidate.nickname) === key(`Bot ${number} 🤖`))) number++;
    const bot = { id: id(), token: null, nickname: `Bot ${number} 🤖`, isBot: true, botDifficulty: 'medio', score: 0, lastSeen: now() };
    room.players.push(bot);
    changed(room);
    return bot;
  }
  function setBotDifficulty(room, player, body) {
    phase(room, 'waiting'); host(room, player);
    bodyFields(body, ['playerId', 'difficulty']);
    if (!BOT_DIFFICULTIES.has(body.difficulty)) fail(400, 'INVALID_INPUT', 'difficulty must be facile, medio or difficile.');
    const bot = room.players.find((candidate) => candidate.id === body.playerId && candidate.isBot);
    if (!bot) fail(404, 'BOT_NOT_FOUND', 'Bot not found in this lobby.');
    bot.botDifficulty = body.difficulty;
    changed(room);
  }
  function removeBot(room, player, body) {
    phase(room, 'waiting'); host(room, player);
    bodyFields(body, ['playerId']);
    const index = room.players.findIndex((candidate) => candidate.id === body.playerId && candidate.isBot);
    if (index < 0) fail(404, 'BOT_NOT_FOUND', 'Bot not found in this lobby.');
    room.players.splice(index, 1);
    changed(room);
  }
  function authenticate(room, header) {
    const match = typeof header === 'string' && /^Bearer ([A-Za-z0-9_-]{43})$/.exec(header);
    const candidate = match && Buffer.from(match[1], 'utf8');
    const player = candidate && room.players.find((p) => typeof p.token === 'string' && crypto.timingSafeEqual(Buffer.from(p.token, 'utf8'), candidate));
    if (!player) fail(401, 'UNAUTHORIZED', 'A valid player bearer token is required.');
    room.lastActive = now();
    player.lastSeen = room.lastActive;
    return player;
  }
  function changed(room) { room.rev++; room.lastActive = now(); }
  function leave(room, player) {
    const wasPlaying = room.phase !== 'waiting';
    room.players = room.players.filter((p) => p.id !== player.id);
    const humans = room.players.filter((candidate) => !candidate.isBot);
    if (!humans.length) { rooms.delete(room.code); return; }
    if (room.hostId === player.id) room.hostId = humans[0].id;
    if (wasPlaying) {
      room.game = null;
      room.phase = 'waiting';
      room.players.forEach((p) => { p.score = 0; });
      room.lastEvent = { type: 'game_aborted', playerId: player.id, nickname: player.nickname };
    }
    changed(room);
  }
  function phase(room, expected) {
    if (room.phase !== expected) fail(409, 'INVALID_PHASE', 'Action is not allowed in this phase.');
  }
  function host(room, player) {
    if (room.hostId !== player.id) fail(403, 'FORBIDDEN', 'Only the host can perform this action.');
  }
  function wordmaster(room, player, required) {
    if ((room.game.round.wordmasterId === player.id) !== required) fail(403, 'FORBIDDEN', required ? 'Only the wordmaster can perform this action.' : 'The wordmaster cannot perform this action.');
  }
  function newRound(room, number) {
    room.players.forEach((player) => {
      player.miniGameWon = false;
      player.hintUsed = false;
      player.hintedOptionId = null;
    });
    room.game.round = { id: id(), number, wordmasterId: room.game.order[(number - 1) % room.game.order.length], prompt: null, options: [], correctId: null, initial: new Map(), discardedId: null, final: new Map(), result: null };
    room.phase = 'setup';
  }
  function botSetup(room, suggestion) {
    const master = room.players.find((candidate) => candidate.id === room.game.round.wordmasterId);
    if (suggestion) {
      const options = shuffle(suggestion.options).map(value => ({ id: id(), text: value }));
      const round = room.game.round;
      round.prompt = suggestion.prompt;
      round.correctId = options.find(option => key(option.text) === key(suggestion.translation)).id;
      round.options = options;
      round.dictionaryVerified = true;
      round.dictionarySense = suggestion.sense;
      room.phase = 'initial-choices';
      changed(room);
      return;
    }
    const levelPairs = WORD_PAIRS.filter(([, , difficulty]) => difficulty === master.botDifficulty);
    const source = levelPairs.length ? levelPairs : WORD_PAIRS;
    const pair = source[Math.min(source.length - 1, Math.floor(random() * source.length))];
    const [prompt, translation] = pair;
    const alternatives = botTranslations.filter((candidate) => key(candidate) !== key(translation));
    const distractors = [];
    while (distractors.length < 4) {
      const index = Math.min(alternatives.length - 1, Math.floor(random() * alternatives.length));
      distractors.push(alternatives.splice(index, 1)[0]);
    }
    const values = shuffle([translation, ...distractors]);
    const options = values.map((value) => ({ id: id(), text: value }));
    const round = room.game.round;
    round.prompt = prompt;
    round.correctId = options.find((option) => key(option.text) === key(translation)).id;
    round.options = options;
    room.phase = 'initial-choices';
    changed(room);
  }
  function botInitialChoice(bot, round) {
    const correct = round.options.find((option) => option.id === round.correctId);
    const knowsPair = round.dictionaryVerified ?? isDictionaryPair(round.prompt, correct.text);
    const confidence = botSkill[bot.botDifficulty] * (knowsPair ? 0.9 : 0.45);
    if (random() < confidence) return correct.id;
    const wrong = round.options.filter((option) => option.id !== round.correctId);
    return wrong[Math.min(wrong.length - 1, Math.floor(random() * wrong.length))].id;
  }
  function botDiscardChoice(room, round) {
    const wrong = round.options.filter((option) => option.id !== round.correctId);
    const selectedWrong = wrong.filter((option) => [...round.initial.values()].includes(option.id));
    const targetChance = { facile: 0.2, medio: 0.65, difficile: 0.95 }[room.players.find((player) => player.id === round.wordmasterId).botDifficulty];
    const candidates = selectedWrong.length && random() < targetChance ? selectedWrong : wrong;
    return candidates[Math.min(candidates.length - 1, Math.floor(random() * candidates.length))].id;
  }
  function botFinalChoice(bot, round) {
    const correct = round.options.find((option) => option.id === round.correctId);
    const knowsPair = round.dictionaryVerified ?? isDictionaryPair(round.prompt, correct.text);
    const initial = round.initial.get(bot.id);
    const available = round.options.filter((option) => option.id !== round.discardedId);
    const initialCorrect = initial === round.correctId;
    const skill = botSkill[bot.botDifficulty];
    const keepInitial = initialCorrect ? 0.55 + skill * 0.4 : 0.1 + (1 - skill) * 0.3;
    if (initial !== round.discardedId && random() < keepInitial) return initial;
    if (random() < skill * (knowsPair ? 0.9 : 0.4)) return correct.id;
    const alternatives = available.filter((option) => option.id !== initial && option.id !== round.correctId);
    const candidates = alternatives.length ? alternatives : available.filter((option) => option.id !== initial);
    return candidates[Math.min(candidates.length - 1, Math.floor(random() * candidates.length))].id;
  }
  function finishRound(room, round) {
    const guesses = room.players.filter((player) => player.id !== round.wordmasterId).map((player) => {
      const initialOptionId = round.initial.get(player.id), finalOptionId = round.final.get(player.id);
      const correct = finalOptionId === round.correctId, changed = initialOptionId !== finalOptionId;
      return { playerId: player.id, initialOptionId, finalOptionId, changed, correct, points: correct ? (changed ? 1 : 3) : 0 };
    });
    const winners = guesses.filter((guess) => guess.correct);
    const correctTranslation = round.options.find((item) => item.id === round.correctId).text;
    const dictionaryVerified = round.dictionaryVerified ?? isDictionaryPair(round.prompt, correctTranslation);
    const wordmasterPoints = winners.length === 0 ? (dictionaryVerified ? 3 : 2) : winners.length === 1 && winners[0].changed ? 1 : 0;
    for (const guess of guesses) room.players.find((player) => player.id === guess.playerId).score += guess.points;
    room.players.find((player) => player.id === round.wordmasterId).score += wordmasterPoints;
    round.result = { number: round.number, wordmasterId: round.wordmasterId, prompt: round.prompt, options: round.options, correctOptionId: round.correctId, discardedOptionId: round.discardedId, guesses, wordmasterPoints, ...(round.dictionarySense ? { sense: round.dictionarySense } : {}) };
    room.game.results.push(round.result);
    room.phase = 'round-result';
  }
  function makeTieBreakCards() {
    const prompts = new Set();
    const cards = [];
    for (const [prompt, translation] of shuffle(WORD_PAIRS)) {
      if (prompts.has(key(prompt))) continue;
      prompts.add(key(prompt));
      const isCorrect = random() < 0.7;
      let option = translation;
      if (!isCorrect) {
        const valid = translationsByPrompt.get(key(prompt)) || new Set();
        const wrongOptions = botTranslations.filter(candidate => !valid.has(key(candidate)));
        if (wrongOptions.length) option = wrongOptions[Math.min(wrongOptions.length - 1, Math.floor(random() * wrongOptions.length))];
      }
      cards.push({ id: id(), prompt, option, translation, isCorrect });
      if (cards.length === TIE_BREAK_CARD_COUNT) break;
    }
    return cards;
  }
  function startTieBreak(room, participantIds, number = 1, fastForwardBots = false) {
    room.game.tieBreakHistory ||= [];
    const startedAt = now() - (fastForwardBots ? TIE_BREAK_DURATION_MS : 0);
    const participants = room.players.filter(player => participantIds.includes(player.id));
    const states = participants.map(player => {
      if (player.isBot) {
        const profile = tieBreakBotProfile[player.botDifficulty] || tieBreakBotProfile.medio;
        const plan = Array.from({ length: profile.answers }, (_, index) => ({
          at: Math.floor((index + 1) * TIE_BREAK_DURATION_MS / profile.answers),
          points: random() < profile.accuracy ? 1 : -2,
        }));
        return [player.id, { score: 0, plan, planIndex: 0 }];
      }
      return [player.id, { score: 0, cards: makeTieBreakCards(), cardIndex: 0 }];
    });
    room.game.tieBreak = {
      id: id(),
      number,
      participantIds: participants.map(player => player.id),
      startedAt,
      endsAt: startedAt + TIE_BREAK_DURATION_MS,
      players: new Map(states),
    };
    room.phase = 'tie-break';
    changed(room);
  }
  function processTieBreak(room) {
    let fastForwardRounds = 0;
    while (room.phase === 'tie-break') {
      const tieBreak = room.game.tieBreak;
      const elapsed = Math.max(0, Math.min(TIE_BREAK_DURATION_MS, now() - tieBreak.startedAt));
      let scoresChanged = false;
      for (const playerId of tieBreak.participantIds) {
        const player = room.players.find(candidate => candidate.id === playerId);
        const state = tieBreak.players.get(playerId);
        if (!player?.isBot || !state) continue;
        while (state.planIndex < state.plan.length && state.plan[state.planIndex].at <= elapsed) {
          state.score += state.plan[state.planIndex].points;
          state.planIndex += 1;
          scoresChanged = true;
        }
      }
      if (scoresChanged) changed(room);
      if (now() < tieBreak.endsAt) return;

      const scores = tieBreak.participantIds.map(playerId => ({
        playerId,
        score: tieBreak.players.get(playerId)?.score ?? 0,
      }));
      const highestScore = Math.max(...scores.map(entry => entry.score));
      const leaders = scores.filter(entry => entry.score === highestScore).map(entry => entry.playerId);
      const wordsByPlayer = Object.fromEntries(tieBreak.participantIds.map(playerId => {
        const state = tieBreak.players.get(playerId);
        const words = (state?.cards || []).slice(0, state?.cardIndex || 0).map(card => ({ prompt: card.prompt, text: card.translation }));
        return [playerId, words];
      }));
      room.game.tieBreakHistory.push({ number: tieBreak.number, participantIds: tieBreak.participantIds, scores, wordsByPlayer });
      if (leaders.length === 1) {
        finishTieBreak(room, leaders[0]);
        return;
      }

      const allBots = leaders.every(playerId => room.players.find(player => player.id === playerId)?.isBot);
      if (allBots && fastForwardRounds >= 50) {
        const winner = leaders.map(playerId => room.players.find(player => player.id === playerId))
          .sort((a, b) => (tieBreakBotProfile[b.botDifficulty]?.accuracy || 0) - (tieBreakBotProfile[a.botDifficulty]?.accuracy || 0))[0];
        finishTieBreak(room, winner.id);
        return;
      }
      fastForwardRounds = allBots ? fastForwardRounds + 1 : 0;
      startTieBreak(room, leaders, tieBreak.number + 1, allBots);
    }
  }
  function finishTieBreak(room, winnerId) {
    const wordsByPlayer = {};
    const lastScores = new Map();
    for (const result of room.game.tieBreakHistory) {
      for (const entry of result.scores) lastScores.set(entry.playerId, entry);
      for (const [playerId, words] of Object.entries(result.wordsByPlayer || {})) {
        wordsByPlayer[playerId] ||= [];
        wordsByPlayer[playerId].push(...words);
      }
    }
    room.game.tieBreakWinnerId = winnerId;
    room.game.tieBreakResult = { ...room.game.tieBreakHistory.at(-1), scores: [...lastScores.values()], wordsByPlayer };
    room.game.tieBreak = null;
    room.phase = 'game-result';
    changed(room);
  }
  function driveBots(room, botSuggestion) {
    for (let step = 0; step < 12; step++) {
      const round = room.game?.round;
      if (!round) return;
      if (room.phase === 'setup') {
        const master = room.players.find((candidate) => candidate.id === round.wordmasterId);
        if (!master?.isBot) return;
        botSetup(room, botSuggestion);
        continue;
      }
      if (room.phase === 'initial-choices') {
        const bots = room.players.filter((candidate) => candidate.isBot && candidate.id !== round.wordmasterId && !round.initial.has(candidate.id));
        if (!bots.length) return;
        for (const bot of bots) {
          round.initial.set(bot.id, botInitialChoice(bot, round));
          if (round.initial.size === 2) room.phase = 'discard';
          changed(room);
        }
        continue;
      }
      if (room.phase === 'discard') {
        const master = room.players.find((candidate) => candidate.id === round.wordmasterId);
        if (!master?.isBot) return;
        round.discardedId = botDiscardChoice(room, round);
        room.phase = 'final-choices';
        changed(room);
        continue;
      }
      if (room.phase === 'final-choices') {
        const bots = room.players.filter((candidate) => candidate.isBot && candidate.id !== round.wordmasterId && !round.final.has(candidate.id));
        if (!bots.length) return;
        for (const bot of bots) {
          round.final.set(bot.id, botFinalChoice(bot, round));
          if (round.final.size === 2) finishRound(room, round);
          changed(room);
        }
        continue;
      }
      return;
    }
  }
  function start(room, player, rematch = false, botSuggestion) {
    phase(room, rematch ? 'game-result' : 'waiting');
    host(room, player);
    if (room.players.length !== 3) fail(409, 'NEED_THREE_PLAYERS', 'Exactly three players are required.');
    room.players.forEach((p) => { p.score = 0; });
    room.game = { order: room.players.map((p) => p.id), round: null, results: [], tieBreakHistory: [] };
    room.lastEvent = null;
    newRound(room, 1);
    changed(room); driveBots(room, botSuggestion);
  }
  function setup(room, player, body, dictionaryMatch) {
    phase(room, 'setup'); wordmaster(room, player, true);
    bodyFields(body, ['prompt', 'options', 'correctIndex', 'sense']);
    const prompt = text(body.prompt, 'prompt', 120);
    if (!Array.isArray(body.options) || body.options.length !== 5) fail(400, 'INVALID_INPUT', 'Exactly five options are required.');
    const values = body.options.map((value) => text(value, 'option', 80));
    if (new Set(values.map(key)).size !== 5) fail(400, 'INVALID_INPUT', 'Options must be distinct ignoring case.');
    if (!Number.isInteger(body.correctIndex) || body.correctIndex < 0 || body.correctIndex > 4) fail(400, 'INVALID_INPUT', 'correctIndex must be an integer from 0 to 4.');
    const options = values.map((value) => ({ id: id(), text: value }));
    const round = room.game.round;
    round.prompt = prompt; round.correctId = options[body.correctIndex].id; round.options = shuffle(options);
    if (dictionaryMatch) { round.dictionaryVerified = dictionaryMatch.verified; round.dictionarySense = dictionaryMatch.sense; }
    room.phase = 'initial-choices'; changed(room); driveBots(room);
  }
  function option(round, body) {
    bodyFields(body, ['optionId']);
    if (typeof body.optionId !== 'string' || !round.options.some((o) => o.id === body.optionId)) fail(400, 'INVALID_OPTION', 'Unknown option.');
    return body.optionId;
  }
  function initial(room, player, body) {
    phase(room, 'initial-choices'); wordmaster(room, player, false);
    const round = room.game.round;
    if (round.initial.has(player.id)) fail(409, 'ALREADY_SUBMITTED', 'Initial choice is already submitted.');
    round.initial.set(player.id, option(round, body));
    if (round.initial.size === 2) room.phase = 'discard';
    changed(room); driveBots(room);
  }
  function discard(room, player, body) {
    phase(room, 'discard'); wordmaster(room, player, true);
    const round = room.game.round;
    const selected = option(round, body);
    if (selected === round.correctId) fail(400, 'INVALID_DISCARD', 'The correct option cannot be discarded.');
    round.discardedId = selected; room.phase = 'final-choices'; changed(room); driveBots(room);
  }
  function confirm(room, player, body) {
    phase(room, 'final-choices'); wordmaster(room, player, false);
    const round = room.game.round;
    if (round.final.has(player.id)) fail(409, 'ALREADY_SUBMITTED', 'Final choice is already confirmed.');
    const selected = option(round, body);
    if (selected === round.discardedId) fail(400, 'INVALID_OPTION', 'The discarded option cannot be selected.');
    if (selected === player.hintedOptionId) fail(400, 'INVALID_OPTION', 'The hinted option is known to be incorrect.');
    round.final.set(player.id, selected);
    if (round.final.size === 2) finishRound(room, round);
    changed(room); driveBots(room);
  }
  function recordMiniGameWin(room, player) {
    wordmaster(room, player, false);
    if (room.game.round.number && !room.miniGameWinners.has(player.id)) {
      room.miniGameWinners.add(player.id);
      player.miniGameWon = true;
      changed(room);
    }
  }
  function useHint(room, player, body) {
    const game = room.game;
    if (!game || !game.round) fail(409, 'INVALID_PHASE', 'No active round.');
    phase(room, 'final-choices');
    wordmaster(room, player, false);
    if (player.hintUsed) fail(409, 'ALREADY_USED', 'Hint already used in this round.');
    if (!room.miniGameWinners.has(player.id)) fail(403, 'FORBIDDEN', 'Player did not win the mini-game.');
    bodyFields(body, []);
    const round = game.round;
    const availableWrongs = round.options.filter(o => o.id !== round.correctId && o.id !== round.discardedId);
    if (availableWrongs.length > 0) {
      const hintedOption = availableWrongs[Math.min(availableWrongs.length - 1, Math.floor(random() * availableWrongs.length))];
      player.hintedOptionId = hintedOption.id;
      player.hintUsed = true;
      changed(room);
    }
  }
  function upcomingTieBreakCards(state) {
    if (!state?.cards) return [];
    return state.cards.slice(state.cardIndex + 1, state.cardIndex + 4).map(card => ({ id: card.id, prompt: card.prompt, option: card.option }));
  }
  function answerTieBreak(room, player, body) {
    processTieBreak(room);
    phase(room, 'tie-break');
    bodyFields(body, ['cardId', 'correct']);
    if (typeof body.cardId !== 'string' || typeof body.correct !== 'boolean') fail(400, 'INVALID_INPUT', 'A card id and yes/no answer are required.');
    const tieBreak = room.game.tieBreak;
    const state = tieBreak.players.get(player.id);
    if (!tieBreak.participantIds.includes(player.id) || player.isBot || !state) fail(403, 'FORBIDDEN', 'You are not a tie-break participant.');
    const card = state.cards[state.cardIndex];
    if (!card || card.id !== body.cardId) fail(409, 'INVALID_CARD', 'This card has already been answered or is no longer current.');
    state.score += body.correct === card.isCorrect ? 1 : -2;
    state.cardIndex += 1;
    changed(room);
    processTieBreak(room);
  }
  function advance(room, player, botSuggestion) {
    phase(room, 'round-result'); host(room, player);
    if (room.game.round.number === room.roundCount) {
      const highestScore = Math.max(...room.players.map(candidate => candidate.score));
      const tiedPlayers = room.players.filter(candidate => candidate.score === highestScore);
      if (tiedPlayers.length > 1) {
        const allBots = tiedPlayers.every(candidate => candidate.isBot);
        startTieBreak(room, tiedPlayers.map(candidate => candidate.id), 1, allBots);
        if (allBots) processTieBreak(room);
      } else room.phase = 'game-result';
    }
    else {
      newRound(room, room.game.round.number + 1);
      room.players.forEach(p => { p.hintUsed = false; });
      room.miniGameWinners.clear();
    }
    changed(room); driveBots(room, botSuggestion);
  }
  function snapshot(room, player) {
    if (room.phase === 'tie-break') processTieBreak(room);
    const game = room.game;
    let round = null, ranking = null;
    if (game) {
      const r = game.round;
      const participants = room.players.filter((p) => p.id !== r.wordmasterId);
      const shared = r.initial.size === 2;
      round = {
        id: r.id, number: r.number, wordmasterId: r.wordmasterId, prompt: r.prompt,
        options: r.options, discardedOptionId: r.discardedId, hintedOptionId: player.hintedOptionId || null,
        initialSubmittedPlayerIds: [...r.initial.keys()],
        initialChoices: participants.filter((p) => shared || p.id === player.id).filter((p) => r.initial.has(p.id)).map((p) => ({ playerId: p.id, optionId: r.initial.get(p.id) })),
        finalConfirmedPlayerIds: [...r.final.keys()],
        myFinalOptionId: r.final.get(player.id) || null,
        result: r.result,
      };
      if (room.phase === 'game-result') {
        const winnerId = game.tieBreakWinnerId;
        const sorted = [...room.players].sort((a, b) => b.score - a.score || (a.id === winnerId ? -1 : b.id === winnerId ? 1 : 0));
        ranking = sorted.map(p => ({
          playerId: p.id,
          score: p.score,
          rank: winnerId
            ? p.id === winnerId ? 1 : sorted.filter(candidate => candidate.score > p.score).length + (p.score === room.players.find(candidate => candidate.id === winnerId).score ? 2 : 1)
            : sorted.findIndex(q => q.score === p.score) + 1,
        }));
      }
    }
    const tieBreak = room.phase === 'tie-break' ? game.tieBreak : null;
    const tieBreakSnapshot = tieBreak ? {
      number: tieBreak.number,
      endsAt: tieBreak.endsAt,
      remainingSeconds: Math.max(0, Math.ceil((tieBreak.endsAt - now()) / 1000)),
      participantIds: tieBreak.participantIds,
      scores: tieBreak.participantIds.map(playerId => ({
        playerId,
        nickname: room.players.find(candidate => candidate.id === playerId)?.nickname,
        score: tieBreak.players.get(playerId)?.score ?? 0,
        isBot: room.players.find(candidate => candidate.id === playerId)?.isBot || false,
      })),
      card: (() => {
        const state = tieBreak.players.get(player.id);
        const card = state?.cards?.[state.cardIndex];
        return card ? { id: card.id, prompt: card.prompt, option: card.option } : null;
      })(),
      // The next cards (without answers) let the client move on instantly while answers are in flight.
      upcoming: upcomingTieBreakCards(tieBreak.players.get(player.id)),
      answered: tieBreak.players.get(player.id)?.cardIndex ?? null,
    } : null;
    return { code: room.code, rev: room.rev, phase: room.phase, hostId: room.hostId, roundCount: room.roundCount, totalRounds: room.roundCount, me: player.id,
      players: room.players.map(({ id, nickname, score, isBot, botDifficulty, miniGameWon, hintUsed }) => ({ id, nickname, score, isBot, miniGameWon, hintUsed, ...(isBot ? { botDifficulty } : {}) })),
      lastEvent: room.lastEvent, round, results: game ? game.results : [], ranking, tieBreak: tieBreakSnapshot,
      tieBreakWinnerId: game?.tieBreakWinnerId || null, tieBreakResult: game?.tieBreakResult || null };
  }
  function activeCount() {
    const time = now();
    sweep();
    let count = 0;
    for (const room of rooms.values()) {
      count += room.players.filter(player => !player.isBot && time - player.lastSeen <= 2 * 60 * 1000).length;
    }
    return count;
  }
  function openLobbies() {
    sweep();
    const time = now();
    return [...rooms.values()]
      .filter(room => room.phase !== 'game-result' && time - room.lastActive <= 2 * 60 * 1000)
      .map(room => ({
        code: room.code,
        creatorNickname: room.creatorNickname,
        roundCount: room.roundCount,
        participantNames: room.players.map(player => player.isBot ? `${player.nickname} (bot)` : player.nickname),
        participantCount: room.players.length,
        maxParticipants: 3,
        phase: room.phase,
        isInProgress: room.phase !== 'waiting',
        joinable: room.phase === 'waiting' && room.players.length < 3,
      }));
  }
  function offerCoffee() {
    coffeeCount += 1;
    return coffeeCount;
  }
  function addMessage(body) {
    bodyFields(body, ['message']);
    if (typeof body.message !== 'string') fail(400, 'INVALID_INPUT', 'Message must be a string.');
    const message = body.message.normalize('NFKC').trim();
    if (!message || message.length > 1000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(message)) {
      fail(400, 'INVALID_INPUT', 'Message must contain 1–1000 characters.');
    }
    if (inbox.count() >= 200) fail(503, 'MESSAGES_FULL', 'Message inbox is full.');
    inbox.add({ id: id(), message, createdAt: new Date(now()).toISOString() });
  }
  return { create, join, addBot, removeBot, setBotDifficulty, get, authenticate, leave, start, setup, initial, discard, confirm, advance, answerTieBreak, snapshot, sweep, activeCount, openLobbies, coffeeCount: () => coffeeCount, offerCoffee, recordMiniGameWin, useHint,
    addMessage, messages: () => inbox.list(), deleteMessage: messageId => inbox.delete(messageId),
    exportState: () => ({ rooms: [...rooms], coffeeCount }) };
}

module.exports = { createStore, ApiError, bodyFields };