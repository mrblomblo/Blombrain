import type { FastifyInstance } from "fastify";
import {
  transcribeSpeech,
  synthesizeSpeech,
  speechResourceManager,
} from "../services/speech.js";
import { parseWithSchema, z } from "../utils/validation.js";

const speechEjectBodySchema = z.object({
  target: z.enum(["stt", "tts", "all"]).optional().default("all"),
});

const speechTranscribeQuerySchema = z.object({
  model: z.string().optional(),
});

const speechSynthesizeBodySchema = z.object({
  text: z.string().trim().min(1, "Text is required and must be a non-empty string for speech synthesis."),
});

export async function speechRoutes(app: FastifyInstance) {
  // GET /api/speech/status
  app.get("/api/speech/status", async (_req, reply) => {
    return reply.send(speechResourceManager.getStatus());
  });

  // POST /api/speech/eject
  app.post("/api/speech/eject", async (req, reply) => {
    const body = parseWithSchema(
      speechEjectBodySchema,
      req.body === undefined ? {} : req.body,
      reply,
      { flatError: true }
    );
    if (!body) return;
    const status = await speechResourceManager.eject(body.target);
    return reply.send({ success: true, status });
  });

  // POST /api/speech/transcribe (multipart file upload)
  app.post("/api/speech/transcribe", async (req, reply) => {
    const query = parseWithSchema(speechTranscribeQuerySchema, req.query ?? {}, reply, {
      flatError: true,
    });
    if (!query) return;

    const data = await req.file();
    if (!data) {
      return reply.status(400).send({ error: "No audio file uploaded." });
    }
    const buf = await data.toBuffer();
    try {
      const result = await transcribeSpeech(
        buf,
        data.filename || "audio.wav",
        data.mimetype || "audio/wav",
        query.model || null
      );
      return reply.send(result);
    } catch (err: any) {
      return reply.status(400).send({
        error: err?.message || "Speech transcription failed.",
      });
    }
  });

  // POST /api/speech/synthesize
  app.post("/api/speech/synthesize", async (req, reply) => {
    const body = parseWithSchema(speechSynthesizeBodySchema, req.body, reply, {
      flatError: true,
    });
    if (!body) return;

    try {
      const { audio, contentType } = await synthesizeSpeech(body.text);
      reply.header("Content-Type", contentType);
      reply.header("Cache-Control", "no-store");
      return reply.send(audio);
    } catch (err: any) {
      return reply.status(500).send({
        error: err?.message || "Speech synthesis failed.",
      });
    }
  });
}
