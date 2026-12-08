const express = require('express');
const { bodyFields } = require('../game');

module.exports = function lobbyRoutes(store, lexicon) {
	const router = express.Router();
	router.post('/', (req, res) => {
		const { room, player } = store.create(req.body);
		res.status(201).json({ playerId: player.id, token: player.token, snapshot: store.snapshot(room, player) });
	});
	router.post('/:code/join', (req, res) => {
		const room = store.get(req.params.code);
		const player = store.join(room, req.body);
		res.status(201).json({ playerId: player.id, token: player.token, snapshot: store.snapshot(room, player) });
	});
	router.use('/:code', (req, res, next) => {
		req.room = store.get(req.params.code);
		req.player = store.authenticate(req.room, req.get('Authorization'));
		next();
	});
	router.get('/:code', (req, res) => res.json({ snapshot: store.snapshot(req.room, req.player) }));
	router.get('/:code/suggestion', async (req, res) => {
		if (req.room.phase !== 'setup' || req.room.game.round.wordmasterId !== req.player.id) {
			return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Only the wordmaster can request a suggestion during setup.' } });
		}
		if (!lexicon) return res.status(503).json({ error: { code: 'LEXICON_UNAVAILABLE', message: 'Dictionary unavailable.' } });
		if (!['facile', 'medio', 'difficile'].includes(req.query.difficulty)) return res.status(400).json({ error: { code: 'INVALID_INPUT', message: 'Invalid difficulty.' } });
		res.json({ suggestion: await lexicon.suggestion(req.query.difficulty) });
	});
	router.get('/:code/dictionary', async (req, res) => {
		if (req.room.phase !== 'setup' || req.room.game.round.wordmasterId !== req.player.id) {
			return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Only the wordmaster can look up translations during setup.' } });
		}
		if (!lexicon) return res.status(503).json({ error: { code: 'LEXICON_UNAVAILABLE', message: 'Dictionary unavailable.' } });
		if (typeof req.query.prompt !== 'string' || !req.query.prompt.trim() || req.query.prompt.length > 120) return res.status(400).json({ error: { code: 'INVALID_INPUT', message: 'Invalid prompt.' } });
		res.json({ translations: await lexicon.translations(req.query.prompt) });
	});
	router.post('/:code/leave', (req, res) => {
		bodyFields(req.body === undefined ? {} : req.body, []);
		store.leave(req.room, req.player);
		res.json({ left: true });
	});
	const action = (path, fn, hasBody = false) => router.post(`/:code/${path}`, (req, res) => {
		if (!hasBody) bodyFields(req.body === undefined ? {} : req.body, []);
		fn(req.room, req.player, req.body);
		res.json({ snapshot: store.snapshot(req.room, req.player) });
	});
	const start = rematch => async (req, res) => {
		bodyFields(req.body === undefined ? {} : req.body, []);
		const first = req.room.players[0];
		let suggestion;
		if (lexicon && first?.isBot && req.room.hostId === req.player.id && req.room.players.length === 3 && req.room.phase === (rematch ? 'game-result' : 'waiting')) {
			suggestion = await lexicon.suggestion(first.botDifficulty);
		}
		store.start(req.room, req.player, rematch, suggestion);
		res.json({ snapshot: store.snapshot(req.room, req.player) });
	};
	router.post('/:code/start', start(false));
	action('add-bot', (room, player) => store.addBot(room, player));
	action('remove-bot', store.removeBot, true);
	action('set-bot-difficulty', store.setBotDifficulty, true);
	router.post('/:code/setup', async (req, res) => {
		if (req.room.phase !== 'setup') return res.status(409).json({ error: { code: 'INVALID_PHASE', message: 'Action is not allowed in this phase.' } });
		if (req.room.game.round.wordmasterId !== req.player.id) {
			return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Only the wordmaster can set up the round.' } });
		}
		let dictionaryMatch;
		if (lexicon && typeof req.body?.prompt === 'string' && Array.isArray(req.body.options) && Number.isInteger(req.body.correctIndex)) {
			const translations = await lexicon.translations(req.body.prompt);
			const known = new Set(translations.map(item => item.translation_key));
			const matches = req.body.options.map((option, index) => typeof option === 'string' && known.has(option.normalize('NFKC').trim().toLowerCase()) ? index : -1).filter(index => index !== -1);
			if (matches.length > 1) return res.status(400).json({ error: { code: 'AMBIGUOUS_OPTIONS', message: 'Multiple options are known translations.' } });
			const answerKey = typeof req.body.options[req.body.correctIndex] === 'string' ? req.body.options[req.body.correctIndex].normalize('NFKC').trim().toLowerCase() : '';
			const answers = translations.filter(item => item.translation_key === answerKey);
			if (req.body.sense !== undefined && (typeof req.body.sense !== 'string' || !answers.some(item => item.sense === req.body.sense))) {
				return res.status(400).json({ error: { code: 'INVALID_INPUT', message: 'The meaning does not match the translation.' } });
			}
			dictionaryMatch = { verified: matches.includes(req.body.correctIndex), sense: req.body.sense || answers.find(item => item.sense)?.sense || '' };
		}
		store.setup(req.room, req.player, req.body, dictionaryMatch);
		res.json({ snapshot: store.snapshot(req.room, req.player) });
	});
	action('initial-choice', store.initial, true);
	action('discard', store.discard, true);
	action('confirm', store.confirm, true);
	action('tie-break-answer', store.answerTieBreak, true);
	action('mini-game-win', store.recordMiniGameWin);
	action('use-hint', store.useHint, true);
	router.post('/:code/advance', async (req, res) => {
		bodyFields(req.body === undefined ? {} : req.body, []);
		let suggestion;
		if (lexicon && req.room.phase === 'round-result' && req.room.hostId === req.player.id && req.room.game.round.number < req.room.roundCount) {
			const next = req.room.game.order[req.room.game.round.number % req.room.game.order.length];
			const bot = req.room.players.find(player => player.id === next && player.isBot);
			if (bot) suggestion = await lexicon.suggestion(bot.botDifficulty);
		}
		store.advance(req.room, req.player, suggestion);
		res.json({ snapshot: store.snapshot(req.room, req.player) });
	});
	router.post('/:code/rematch', start(true));
	return router;
};



