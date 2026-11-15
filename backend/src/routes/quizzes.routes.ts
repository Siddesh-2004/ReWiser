// src/routes/quizzes.routes.ts
import { Router } from 'express';
import type { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import { answer, complete, show, start } from '../controllers/quizzes.controller';

// Audio stays in memory (a few MB at most) and is forwarded straight to the AI server
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

function logAudioRequest(req: Request, res: Response, next: NextFunction) {
	const startedAt = Date.now();
	console.info('[audio-upload] request received', {
		method: req.method,
		contentType: req.get('content-type'),
		contentLength: req.get('content-length'),
	});
	res.on('finish', () => {
		console.info('[audio-upload] response sent', {
			statusCode: res.statusCode,
			durationMs: Date.now() - startedAt,
		});
	});
	next();
}

export const quizzesRouter = Router();

quizzesRouter.post('/', start);
quizzesRouter.get('/:id', show);
quizzesRouter.post('/questions/:questionId/answer', logAudioRequest, upload.single('audio'), answer);
quizzesRouter.post('/:id/complete', complete);