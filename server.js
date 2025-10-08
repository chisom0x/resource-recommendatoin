// server.js
import express from 'express';
import dotenv from 'dotenv';
import fs from 'fs/promises';
import path from 'path';
import cors from 'cors';
import { GoogleGenAI } from '@google/genai';

dotenv.config();

const app = express();
app.use(express.json({ limit: '200kb' }));
app.use(cors());

const PORT = process.env.PORT || 8080;
const DATA_FILE = path.resolve('./resources.json');

// initialize Gemini client (SDK picks up GEMINI_API_KEY from env)
const ai = new GoogleGenAI({});

// Helper: Extract text safely from response object
function extractText(resp) {
  // SDK examples often expose `resp.text` (or similar) — be defensive.
  if (!resp) return '';
  if (typeof resp.text === 'string') return resp.text;
  if (typeof resp.text === 'function') return resp.text();
  // Fallbacks for nested structure
  try {
    const cand = resp?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (cand) return cand;
  } catch (e) {}
  return JSON.stringify(resp);
}

// Helper: try to find a JSON array substring if the model wrapped extra text
function extractJsonArrayString(s) {
  const first = s.indexOf('[');
  const last = s.lastIndexOf(']');
  if (first !== -1 && last !== -1 && last > first) {
    return s.slice(first, last + 1);
  }
  return null;
}

async function readExisting() {
  try {
    const raw = await fs.readFile(DATA_FILE, 'utf8');
    return JSON.parse(raw);
  } catch (e) {
    return [];
  }
}

async function writeMerged(newItems = []) {
  const existing = await readExisting();
  const seen = new Set(
    existing.map(
      (x) =>
        (x.url || '').trim().toLowerCase() ||
        (x.title || '').trim().toLowerCase()
    )
  );
  const merged = [...existing];
  for (const it of newItems) {
    const key = (it.url || it.title || '').trim().toLowerCase();
    if (!key) continue;
    if (!seen.has(key)) {
      merged.push(it);
      seen.add(key);
    }
  }
  await fs.writeFile(DATA_FILE, JSON.stringify(merged, null, 2), 'utf8');
  return merged;
}

function validateResourceArray(arr) {
  const required = [
    'title',
    'url',
    'short_description',
    'experience_in_years',
    'resource_level',
    'goal',
    'bucket',
    'format',
    'role',
  ];

  if (!Array.isArray(arr)) throw new Error('Parsed result is not an array');
  for (const [i, item] of arr.entries()) {
    for (const f of required) {
      if (!(f in item))
        throw new Error(`Missing field "${f}" in item index ${i}`);
    }
    if (!Array.isArray(item.role))
      throw new Error(`Field "role" must be an array in item index ${i}`);
  }
  return true;
}

// POST /api/recommend
app.post('/api/recommend', async (req, res) => {
  try {
    const {
      role = 'software_engineer',
      experience_in_years = '0-2',
      goal = 'START',
      bucket = 'SKILL',
      format = 'video',
      count = 20,
    } = req.body;

    const prompt = `
You are an expert career development advisor and learning resource curator with deep knowledge of industry-standard educational platforms, professional development pathways, and skill acquisition frameworks.

TASK: Generate exactly ${count} highly relevant, publicly accessible learning resources.

CONTEXT PARAMETERS:
- Target Role: ${role}
- Experience Level: ${experience_in_years} years
- Career Goal: ${goal}
- Resource Category: ${bucket}
- Preferred Format: ${format}

CRITICAL REQUIREMENTS:

1. RESOURCE QUALITY & ACCESSIBILITY:
   - Only include resources from reputable platforms (Coursera, edX, YouTube channels with >100K subs, Medium publications, established podcasts, etc.)
   - Verify URLs are valid and publicly accessible (no paywalls, no login requirements)
   - Prioritize resources published or updated within the last 2-3 years
   - Ensure content directly addresses the specified experience level and goal

2. EXPERIENCE LEVEL MATCHING:
   - "0-2" years: Focus on fundamentals, terminology, basic concepts, getting started guides
   - "3-5" years: Intermediate topics, best practices, real-world application, case studies
   - "6-9" years: Advanced techniques, architecture, leadership, strategic thinking
   - "10+" years: Thought leadership, industry trends, organizational impact, mentorship

3. GOAL ALIGNMENT:
   - START: Entry-level content, career basics, foundational skills, portfolio building
   - TRANSITION: Transferable skills, industry comparisons, pivot strategies, rebranding
   - VISIBILITY: Personal branding, networking, public speaking, content creation, thought leadership
   - SUSTAIN: Work-life balance, burnout prevention, long-term career planning, mentorship

4. BUCKET SPECIFICITY:
   - SKILL: Technical/hard skills, tools, frameworks, methodologies, certifications
   - VISIBILITY: Marketing yourself, building authority, social media presence, speaking opportunities
   - SECURE: Job search tactics, interview prep, salary negotiation, contract review, financial planning

5. DESCRIPTION QUALITY:
   - Maximum 25 words, but be specific and actionable
   - Include what the learner will gain (e.g., "Learn React hooks through 5 real-world projects" not "React tutorial")
   - Mention the creator/platform if it adds credibility

6. ROLE & INDUSTRY MAPPING:
   - Assign 1-3 relevant job roles per resource (use snake_case: software_engineer, product_manager, data_scientist, etc.)
   - Ensure role and industry are logically connected to the resource content

7. FORMAT CONSISTENCY:
   - video: YouTube, Vimeo, course lectures
   - article: Blog posts, documentation, written guides
   - podcast: Audio-only content, interviews
   - webinar: Live or recorded seminars, panel discussions
   
OUTPUT FORMAT:
Return ONLY a valid JSON array with NO additional text, markdown formatting, or explanations.
Each object must strictly follow this schema:

[
  {
    "title": "string (resource name)",
    "url": "string (valid HTTPS URL)",
    "short_description": "string (max 25 words, specific and actionable)",
    "experience_in_years": "string (must match one of: '0-2', '3-5', '6-9', '10+')",
    "resource_level": "string (must be: 'beginner' | 'intermediate' | 'advanced')",
    "goal": "string (must be: 'START' | 'TRANSITION' | 'VISIBILITY' | 'SUSTAIN')",
    "bucket": "string (must be: 'SKILL' | 'VISIBILITY' | 'SECURE')",
    "format": "string (must be: 'video' | 'article' | 'podcast' | 'webinar')",
    "role": ["string array of 1-3 snake_case role names"],
  }
]

VALIDATION CHECKLIST BEFORE RESPONDING:
☑ All URLs are valid and publicly accessible
☑ Experience levels match content difficulty
☑ Descriptions are under 25 words and specific
☑ All enum values match exactly (case-sensitive)
☑ Each resource has both role and industry arrays
☑ JSON is valid and parseable
☑ Exactly ${count} resources provided
☑ No markdown code fences or explanatory text

Generate the resources now:
`;

    // call Gemini
    const response = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: prompt,
      config: { thinkingConfig: { thinkingBudget: 0 } }, // optional: reduce 'thinking' if you want speed
    });

    const rawText = extractText(response);
    let jsonText = rawText.replace(/```json|```/g, '').trim();
    let parsed = null;

    // Try parsing direct, else extract bracketed array substring
    try {
      parsed = JSON.parse(jsonText);
    } catch (err) {
      const arrStr = extractJsonArrayString(jsonText);
      if (arrStr) {
        parsed = JSON.parse(arrStr);
      } else {
        throw new Error('Could not parse JSON from model output.');
      }
    }

    // validate
    validateResourceArray(parsed);

    // Save & merge into resources.json (dedupe by url/title)
    const merged = await writeMerged(parsed);

    return res.json({
      success: true,
      generated_count: parsed.length,
      total_saved: merged.length,
      data: parsed,
    });
  } catch (err) {
    console.error('ERROR /api/recommend:', err);
    return res
      .status(500)
      .json({ success: false, message: err.message || 'server error' });
  }
});

app.get('/api/resources', async (req, res) => {
  const all = await readExisting();
  res.json({ success: true, count: all.length, data: all });
});

app.listen(PORT, () => {
  console.log(`✅ server listening on http://localhost:${PORT}`);
});
