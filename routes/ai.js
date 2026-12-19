const express = require('express');
const { GoogleGenAI } = require('@google/genai');

const router = express.Router();
const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

// Your daily work rules / notes go here (later you can load these from PostgreSQL)
const MY_WORK_NOTES = `
You are a helpful assistant for The Time Travelers (carpooling app).
- Keep replies short and polite.
- Scheduled rides are auto-cancelled after 1 hour if not started.
- Payments are processed in INR via UPI.
`;

router.post('/ask-ai', async (req, res) => {
  try {
    const { question } = req.body;
    if (!question) {
      return res.status(400).json({ error: 'Question is required' });
    }

    const response = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: question,
      config: {
        systemInstruction: MY_WORK_NOTES,
      },
    });

    res.json({ answer: response.text });
  } catch (err) {
    console.error('AI error:', err);
    res.status(500).json({ error: 'Failed to get AI response' });
  }
});

module.exports = router;