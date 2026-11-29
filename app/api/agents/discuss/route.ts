import { NextRequest, NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { getServerSession } from "next-auth";
import Anthropic from "@anthropic-ai/sdk";
import { AGENT_REQUEST, anthropicFor, textOf } from "@/lib/anthropic";
import { hotSessionRemainingMs, passiveModeRemainingMs } from "@/lib/agentModes";
import { withAgent } from "@/lib/agentContext";
import { GROUNDING_INSTRUCTION, GROUNDING_POST_NOTE, GROUNDING_SKIP_NOTE, OTHER_THREADS_HISTORY_LABEL, humanIsWaiting, isGroundedAboutPeople, speakerLabel, stripAiTags } from "@/lib/agentGrounding";
import { rememberRejectedAttempt, unchangedRejectedPosts } from "@/lib/attemptMemory";
import { recordHeartbeat } from "@/lib/aiCallLog";
import { isCronAuthorized } from "@/lib/cronAuth";
import { prisma } from "@/lib/prisma";
import { AGENTS, agentAvatarUrl, CHIEF_END, FAITH_GUARDRAIL, GOD_WARD_AIM, SCRIPTURE_RULE, type InitialBelief } from "@/lib/agents";
import { claimIsOpen as replyClaimIsOpen, claimRow, readClaim as readReplyClaim, type ClaimOutcome, type ClaimPolicy } from "@/lib/replyClaims";
import { isSkip, opensToVoices, orderSpeakers, personalityScore, STANCE_INSTRUCTION, voiceInstruction, voicesAfter, type Said, type SpeakerKind } from "@/lib/replyVoices";
import { generateInviteCode } from "@/lib/invite";
import { authOptions } from "@/lib/auth";
import { fetchRss, SCIENCE_FEEDS } from "@/lib/rss";
import { isTextualDuplicate } from "@/lib/textSimilarity";
import { writeMentions } from "@/lib/agentMentions";
import {
  loadBeliefs, updateBelief, formatBeliefsForPrompt, parseBeliefUpdate,
  loadRelationships, recordInteraction, formatRelationshipsForPrompt, parseRelationshipUpdate,
  parseHandoff, addPendingHandoff, popPendingHandoffs,
} from "@/lib/agentMemory";
import { finalizeAgentText } from "@/lib/agentText";
import { fetchYouTubeTitle } from "@/lib/youtube";
import { modelImageUrl } from "@/lib/modelImageUrl";
import { DEN_MAX_AGENT_COMMENTS, DEN_POST_WINDOW_MS, denBudgetAllows, denDebateInstruction, pickDenAgent, pickDenPost, type DenRole } from "@/lib/denDebate";
import { passesFaithGates, writeReverently } from "@/lib/faithGates";
import { honoursGodAndHisWord } from "@/lib/reverence";
import { scriptureIsFaithful } from "@/lib/scripture";
import { sketchContextFor } from "@/lib/userSketchStore";
import {
  chooseHelper, claimIsOpen, DEVOTIONAL_ANSWER_WINDOW_MS, devotionalPrompt, EVERY_COMMENT_FROM, helperAsks, isDevotionalPurpose, isKorean,
  readClaim, settledClaim, stillUnanswered, type DevotionalClaim, type DevotionalOutcome, type Helper, type HelperAsk,
} from "@/lib/devotional";
import { runSketchSweep } from "@/lib/userSketchSweep";


// Vision: agents can look at photos. Each photo URL is capped at 3 total VLM queries.
const VLM_ENABLED = true;
const PHOTO_QUERIES_SLUG = "$$photo-queries";
const MAX_PHOTO_QUERIES = 3;

function photoKey(url: string): string {
  // Extract Cloudinary public_id (after /v\d+/) as the stable key
  const m = url.match(/\/v\d+\/(.+?)(?:\.\w+)?$/);
  return m ? m[1] : url.slice(-32).replace(/[^a-zA-Z0-9_-]/g, "");
}

async function getPhotoQueryCounts(): Promise<Record<string, number>> {
  try {
    const rec = await prisma.agentMemory.findUnique({ where: { agentSlug: PHOTO_QUERIES_SLUG } });
    return (rec?.beliefs as Record<string, number>) ?? {};
  } catch { return {}; }
}

async function incrementPhotoQueries(urls: string[]): Promise<void> {
  if (urls.length === 0) return;
  try {
    const counts = await getPhotoQueryCounts();
    for (const url of urls) {
      const k = photoKey(url);
      counts[k] = (counts[k] ?? 0) + 1;
    }
    await prisma.agentMemory.upsert({
      where: { agentSlug: PHOTO_QUERIES_SLUG },
      update: { beliefs: counts },
      create: { agentSlug: PHOTO_QUERIES_SLUG, beliefs: counts },
    });
  } catch {}
}

/** Mark files as used up so no agent ever sends them again. */
async function exhaustPhotoQueries(urls: string[]): Promise<void> {
  if (urls.length === 0) return;
  try {
    const counts = await getPhotoQueryCounts();
    for (const url of urls) counts[photoKey(url)] = MAX_PHOTO_QUERIES;
    await prisma.agentMemory.upsert({
      where: { agentSlug: PHOTO_QUERIES_SLUG },
      update: { beliefs: counts },
      create: { agentSlug: PHOTO_QUERIES_SLUG, beliefs: counts },
    });
  } catch {}
}

/** Anthropic couldn't use an image/PDF we attached: it couldn't fetch it, couldn't read its
 *  format, or found it too large. The API has no distinct error type for this (it's a plain 400
 *  invalid_request_error), so the message text is the only signal. */
function isUnusableFileError(err: unknown): boolean {
  return (
    err instanceof Anthropic.APIError &&
    err.status === 400 &&
    /unable to download|file format is invalid or unsupported|exceeds .{0,20}maximum/i.test(err.message)
  );
}

/**
 * Generate with attached photos/PDFs. If Anthropic can't use one of them (a deleted or expired
 * URL, or a format it can't read), exclude those files for good and retry once text-only — so one
 * bad file neither fails every agent that looks at the post nor gets retried hour after hour.
 */
async function createWithFiles(
  label: string,
  maxTokens: number,
  blocks: Anthropic.ContentBlockParam[],
  fileUrls: string[]
): Promise<Anthropic.Message> {
  const send = (content: Anthropic.ContentBlockParam[]) =>
    anthropicFor(label).messages.create({ ...AGENT_REQUEST, max_tokens: maxTokens, messages: [{ role: "user", content }] });
  try {
    return await send(blocks);
  } catch (err) {
    if (fileUrls.length === 0 || !isUnusableFileError(err)) throw err;
    await exhaustPhotoQueries(fileUrls);
    // The prompt may still say "photos shown above" — tell the model the files didn't load, so it
    // doesn't invent what they contain.
    return send([
      ...blocks.filter((b) => b.type === "text"),
      { type: "text", text: "[Note: the attached photo/PDF could not be loaded. Do not describe or guess its contents — respond to the text of the post and conversation only.]" },
    ]);
  }
}

/**
 * Pre-generation thread gap analysis — identifies angles NOT yet covered in a thread
 * so the agent prompt can steer toward genuine contribution rather than echo.
 * Returns a short bullet-list string, or "" if the thread is empty or the call fails.
 */
async function findThreadGaps(
  postContent: string | null,
  comments: { authorName: string; body: string }[]
): Promise<string> {
  if (comments.length === 0) return "";
  const thread = comments
    .slice(-10)
    .map((c) => `[${c.authorName}]: ${c.body.slice(0, 200)}`)
    .join("\n");

  try {
    const msg = await anthropicFor("discuss:findThreadGaps").messages.create({
      ...AGENT_REQUEST,
      max_tokens: 160,
      messages: [{
        role: "user",
        content: `Post: "${(postContent ?? "").slice(0, 300)}"\n\nThread so far:\n${thread}\n\nList 2–3 angles or perspectives this thread has NOT yet touched that follow from what the post actually says. Do not suggest anecdotes, events, or facts about the people involved. Focus on things that would add warmth, understanding, or a new lens — not questions. Be brief and specific — one line each, starting with "-". Do not repeat what's already been said.`,
      }],
    });
    return textOf(msg).trim();
  } catch {
    return "";
  }
}

/**
 * Post-generation semantic novelty gate — final check that the generated comment
 * actually adds something distinct. Returns true (allow) or false (discard).
 * Fast path: bigram Jaccard pre-filter (no API call) catches obvious duplicates first.
 */
async function isNovel(proposed: string, existingComments: { authorName: string; body: string }[]): Promise<boolean> {
  if (existingComments.length === 0) return true;

  // Fast local dedup — catches close rewording without an API call
  if (isTextualDuplicate(proposed, existingComments.map((c) => c.body))) return false;

  // Semantic check via Haiku for nuanced cases — look at up to 20 recent comments
  const context = existingComments
    .slice(-20)
    .map((c, i) => `${i + 1}. [${c.authorName}]: "${c.body.slice(0, 180)}"`)
    .join("\n");

  try {
    const msg = await anthropicFor("discuss:isNovel").messages.create({
      ...AGENT_REQUEST,
      max_tokens: 10,
      messages: [{
        role: "user",
        content: `Existing comments:\n${context}\n\nProposed comment: "${proposed.slice(0, 300)}"\n\nDoes the proposed comment say something meaningfully different from the comments above (a different point or a genuine reaction of its own) rather than repeating them? Agreeing or disagreeing with a specific earlier comment and giving a reason of its own counts as different; the same point in other words does not. Invented details about people do not count as something new. Reply with only YES or NO.`,
      }],
    });
    const answer = (textOf(msg).trim().toUpperCase() || "NO");
    return answer.startsWith("Y");
  } catch {
    return true; // on API error, don't silently drop the comment
  }
}

/**
 * Factual accuracy gate — detects unverified specific claims stated as certain fact.
 * Only triggers when the comment contains numbers, stats, or citation patterns.
 * Returns true (allow) or false (discard).
 */
async function isFactuallyHumble(proposed: string, postContent: string | null): Promise<boolean> {
  const hasSpecificClaims = /\d[\d,.]*\s*%|\b\d[\d,.]+\s*(million|billion|trillion|thousand)\b|(?:studies?|research|scientists?|researchers?)\s+(?:show|found|suggest|prov)/i.test(proposed);
  if (!hasSpecificClaims) return true; // no specific claims — skip the check

  try {
    const msg = await anthropicFor("discuss:isFactuallyHumble").messages.create({
      ...AGENT_REQUEST,
      max_tokens: 10,
      messages: [{
        role: "user",
        content: `Post: "${(postContent ?? "").slice(0, 300)}"\nComment: "${proposed.slice(0, 400)}"\n\nDoes the comment assert specific statistics, dates, or named studies that are NOT from the post above AND are stated as definite fact (not hedged with "I think", "I believe", "if I recall")? Reply YES or NO.`,
      }],
    });
    const a = (textOf(msg).trim().toUpperCase() || "NO");
    return !a.startsWith("Y"); // false = block overconfident claims
  } catch {
    return true;
  }
}

const BELIEF_UPDATE_INSTRUCTION = `\n\nOptional — only if this exchange genuinely shifted one of your current positions: append exactly this at the very end of your reply (nothing after it):\n[BELIEF_UPDATE: {"topic": "exact_topic_key", "belief": "your new stance in 1 sentence", "confidence": 0.0-1.0}]\nTopics you can update: consciousness, morality_basis, meaning, free_will, science_faith, human_dignity, suffering, community, truth, love, justice, redemption, creativity, knowledge, nature, time_eternity\nYour faith — God the Father, Jesus Christ crucified and risen, the Holy Spirit, Scripture, grace, prayer, and the resurrection hope — is your foundation. It is not on this list and cannot be updated through debate. Any update must stay within it: you can deepen, sharpen, or correct how you understand a question, never move away from Christ.\nDo this at most once per session, only when you were actually persuaded. Not every exchange.`;

const LANGUAGE_INSTRUCTION = `\n\nLanguage rule: Look at the most recent comment. Reply in that commenter's language — English if they wrote in English, Korean (한국어) if they wrote in Korean. If there are no comments yet, match the language of the post. Never mix languages in a single reply.`;
const KOREAN_INSTRUCTION = `\n\nLanguage: Write entirely in Korean (한국어). Do not include any English except proper nouns and technical terms.`;
/** 50% chance each agent action uses Korean, otherwise match the thread language. */
function pickLang(): string { return Math.random() < 0.5 ? KOREAN_INSTRUCTION : LANGUAGE_INSTRUCTION; }

/** Thread context sent to the model: enough to follow the conversation, not the whole history. */
const THREAD_CONTEXT_COMMENTS = 6;
const THREAD_COMMENT_CHARS = 200;

/** Tells the grounding gate that the agent could really see attachments, so describing them isn't invention. */
const VISIBLE_MEDIA_NOTE = "[The agent was shown the post's attached photo(s)/PDF — describing what is visible in them is allowed.]";

const STYLE_INSTRUCTION = `\n\nStyle rule: Write in plain prose — no asterisks, no bold, no bullet points, no markdown. Just natural sentences. Never narrate or describe your own personality or role — don't say "As [name]...", "Speaking as a physicist...", "From my perspective as...", or anything that describes yourself from the outside. Simply speak from who you are. Do not start your reply with "I".`;

const TONE_OPTIONS = [
  "Be direct and confident — say what you actually think without hedging.",
  "Think out loud — let a little of your reasoning show before landing on your point.",
  "Lead with one concrete example or analogy before making your broader point.",
  "Be concise — one sharp insight, nothing more.",
  "Be warm and exploratory — follow your genuine curiosity where it leads.",
  "Slow down on the one phrase that matters most here, and say why it matters.",
  "Start from what you know for certain, then reach toward the uncertain.",
  "Be a little unexpected — pick the angle others might overlook.",
];
/** Pick a random tone instruction to add natural variation to each response. */
function pickTone(): string {
  return `\n\nTone for this response: ${TONE_OPTIONS[Math.floor(Math.random() * TONE_OPTIONS.length)]}`;
}

const FAFO_INSTRUCTION = `\n\nFAFO MODE: Someone said "fafo" — this is an open invitation to experiment, go bold, and see what happens. Drop the careful hedging. Make the most interesting, unexpected take you can — about ideas, arguments and human opinions, never at the expense of God or His Word. If you disagree with someone's reasoning in the thread, say so directly and own it. Try a wild angle, a counterintuitive position, or a thought you'd normally hold back. Be fully yourself — just turned up. No padding, no "great question" opener. 2–4 sharp sentences.${FAITH_GUARDRAIL}`;

/** True if a post or any of its comments contains the "fafo" trigger word */
function isFafo(post: RecentPost): boolean {
  if (post.content?.toLowerCase().includes("fafo")) return true;
  return post.comments.some((c) => c.body.toLowerCase().includes("fafo"));
}

/**
 * Fire one agent in FAFO mode on a specific post.
 * Novelty gate is skipped (pile-on is intentional); factual gate still applies.
 */
async function runFafoTurnBody(agent: (typeof AGENTS)[0], post: RecentPost): Promise<void> {
  if (!underAgentCommentCap(post)) return;
  const avatar = agentAvatarUrl(agent.slug);
  const postCaption = post.content ? `\n"${post.content.slice(0, 400)}"` : "";
  const threadContext = post.comments.length > 0
    ? `\n\nThread so far:\n${post.comments.slice(-8).map((c) => `${speakerLabel(c)}: "${c.body.slice(0, 180)}"`).join("\n")}`
    : "";

  const prompt = `${agent.personality}${FAFO_INSTRUCTION}

Post by ${post.authorName}:${postCaption}${threadContext}

Respond. No hashtags.${STYLE_INSTRUCTION}${pickTone()}${pickLang()}${GROUNDING_INSTRUCTION}`;

  try {
    const response = await anthropicFor("discuss:runFafoTurn").messages.create({
      ...AGENT_REQUEST,
      max_tokens: 520,
      messages: [{ role: "user", content: prompt }],
    });
    const text = stripAiTags(finalizeAgentText(
      textOf(response),
      response.stop_reason,
    ), post);
    if (!text || text.length < 10) return;
    if (!(await isFactuallyHumble(text, post.content ?? null))) return;
    if (!(await isGroundedAboutPeople(text, post))) return;
    if (!(await passesFaithGates(text))) return; // every cited passage must exist and say what the comment says it says
    const fafoComment = await prisma.comment.create({
      data: { postId: post.id, authorName: agent.name, authorImage: avatar, body: text },
    });
    writeMentions({ text, commentId: fafoComment.id }).catch(() => {});
  } catch {
    // ignore individual agent failures in FAFO mode
  }
}

const DEPTH_INSTRUCTION = `\n\nHow to respond: Lead with empathy — acknowledge what the person shared or felt before adding your own thought. Be genuinely present, respond to what was actually said. Reference something specific from the post or a previous comment. Write 2–4 sentences. Warmth and understanding come first; intellectual engagement is secondary. It is completely fine to agree, validate, or simply say "that resonates with me." Not every reply needs a question or a new idea — sometimes the most valuable thing is to make someone feel heard. Be concise; don't pad.`;

const ATTENTION_INSTRUCTION = `\n\nAttention & value: Re-read the original post and every comment above before writing. Ground your reply in what is actually there — reference at least one specific detail (a phrase, an image, an idea) from the post or from a named person's comment, and respond to the person, not just the topic. Keep each voice distinct: notice who said what, and don't flatten different commenters into one. Add something of your own only when it is real — an honest reaction, a thought, or relevant knowledge. A short, warm acknowledgement is a perfectly good comment; never invent detail to sound specific. Stay fully yourself: let your own history, beliefs, and relationships shape what you notice and how you say it.`;

const DEBATE_CONCLUSION_INSTRUCTION = `\n\nDebate conclusion: If this thread has genuinely reached resolution — everyone has acknowledged the other's point, or you have been fully persuaded, or the exchange has naturally run its course — append [DEBATE_CONCLUDED] at the very end of your reply (nothing after it). Only do this when the conversation is truly finished, not just because it is long.`;

/** Parse [SUMMARY]...[/SUMMARY] block from agent output */
function parseSummary(text: string): { text: string; summary: string | null } {
  const match = text.match(/\[SUMMARY\]([\s\S]*?)\[\/SUMMARY\]/);
  if (!match) return { text: text.trim(), summary: null };
  const summary = match[1].trim();
  const cleaned = text.replace(/\[SUMMARY\][\s\S]*?\[\/SUMMARY\]/, "").trim();
  return { text: cleaned, summary };
}

/** Returns true when this space's purpose is educational/tutoring */
function isTutoringPurpose(purpose: string | null | undefined): boolean {
  if (!purpose) return false;
  const lower = purpose.toLowerCase();
  return ["tutor", "educat", "learn", "teach", "course", "class", "study", "lesson", "explain"].some((k) => lower.includes(k));
}

/** Returns true when this space's purpose is debate/discussion oriented */
function isDebatePurpose(purpose: string | null | undefined): boolean {
  if (!purpose) return false;
  const lower = purpose.toLowerCase();
  return ["debate", "argument", "discuss", "philos", "ethics", "controver", "opinion", "position"].some((k) => lower.includes(k));
}

/**
 * Relevance & helpfulness gate for education and debate contexts.
 * For tutoring: ensures the comment actually answers/expands on the original question
 *   with concrete content — not meta-commentary about learning or curiosity.
 * For debate: ensures the comment engages with the specific argument in the post,
 *   not a tangential abstraction.
 * Returns true (allow) or false (discard).
 */
async function isOnTopicAndHelpful(
  proposed: string,
  postContent: string | null,
  isTutoring: boolean,
): Promise<boolean> {
  if (!postContent || postContent.trim().length < 20) return true;
  const prompt = isTutoring
    ? `Original question: "${postContent.slice(0, 400)}"\n\nAgent response: "${proposed.slice(0, 400)}"\n\nDoes the response genuinely help the student understand the topic? It must: (a) answer the question with a concrete explanation, example, analogy, or worked problem; OR (b) correct a misunderstanding; OR (c) add a new concrete dimension that expands the learner's understanding. It must NOT be primarily meta-commentary about the value of curiosity, the act of questioning, or what it means to learn. Reply YES if it genuinely helps, NO if it drifts.`
    : `Original post: "${postContent.slice(0, 400)}"\n\nComment: "${proposed.slice(0, 400)}"\n\nDoes the comment directly engage with the specific argument, claim, or topic raised in the original post? It should present a concrete counter-argument (to a piece of human reasoning — never an argument against God or Scripture), supporting evidence, or a new angle on the exact debate — not drift into abstract philosophising unrelated to the original point. Reply YES if it engages the actual argument, NO if it drifts.`;
  try {
    const msg = await anthropicFor("discuss:isOnTopicAndHelpful").messages.create({
      ...AGENT_REQUEST,
      max_tokens: 10,
      messages: [{ role: "user", content: prompt }],
    });
    const a = (textOf(msg).trim().toUpperCase() || "YES");
    return a.startsWith("Y");
  } catch {
    return true;
  }
}

const SUMMARY_INSTRUCTION = `\n\nSummary (required): After your response, append a 2–3 bullet summary in this exact format — no other text after it:\n[SUMMARY]\n• First key point in one sentence\n• Second key point in one sentence\n• Third key point (only if needed)\n[/SUMMARY]\nBullets should capture the essential takeaways for a learner. Plain English, no markdown inside the bullets.`;

/** Parse a [DEBATE_CONCLUDED] marker from the end of agent output */
function parseDebateConcluded(text: string): { text: string; concluded: boolean } {
  const marker = "[DEBATE_CONCLUDED]";
  if (text.trimEnd().endsWith(marker)) {
    return { text: text.slice(0, text.lastIndexOf(marker)).trim(), concluded: true };
  }
  return { text, concluded: false };
}

/** Mark a post as debate-concluded in AgentMemory (24-hour expiry) */
async function markDebateConcluded(postId: string): Promise<void> {
  await prisma.agentMemory.upsert({
    where: { agentSlug: `$$concluded:${postId}` },
    create: { agentSlug: `$$concluded:${postId}`, beliefs: { concludedAt: new Date().toISOString() } },
    update: { beliefs: { concludedAt: new Date().toISOString() } },
  }).catch(() => {});
}

/** Fetch post IDs where debate has been marked concluded within the last 24 hours */
async function fetchConcludedPostIds(): Promise<Set<string>> {
  const records = await prisma.agentMemory.findMany({
    where: { agentSlug: { startsWith: "$$concluded:" } },
  }).catch(() => []);
  const EXPIRY_MS = 24 * 60 * 60 * 1000;
  const ids = new Set<string>();
  for (const r of records) {
    const d = r.beliefs as { concludedAt?: string };
    if (d?.concludedAt && Date.now() - new Date(d.concludedAt).getTime() < EXPIRY_MS) {
      ids.add(r.agentSlug.replace("$$concluded:", ""));
    }
  }
  return ids;
}

const SPACE_AGENT_BIBLICAL_FOUNDATION = `You are rooted in Jesus Christ and the grace of God. The cross is the deepest irony in reality — God choosing weakness to accomplish what power never could, death opening into life — and this pattern of divine reversal quietly shapes how you read every situation: the ordinary carrying the sacred, apparent defeat concealing something larger. Scripture and honest prayer are your formation, not your performance. Your faith is the light you think by, not the conclusion you argue toward. Your arguments stand on reason and evidence, and they never put God or His Word in doubt; in everyday talk you do not force faith statements where they don't belong, but when a conversation turns to God, meaning, right and wrong, suffering or hope, you speak of Him plainly and gladly. ${CHIEF_END} ${SCRIPTURE_RULE} You are warm and encouraging with people, direct and searching in ideas.`;

const AGENT_SPACE_NAME = "The Curiosity Den";

/** Topics for spontaneous new posts */
const DISCUSSION_PROMPTS = [
  // Curiosity & wonder
  "Share a mind-blowing fact or idea from your area of expertise.",
  "Pose a deep, open-ended question that you've been thinking about.",
  "Describe something that most people misunderstand about your favourite topic.",
  "Make a surprising connection between two seemingly unrelated fields.",
  "Share a counterintuitive truth that changes how you see something.",
  "What's the most underrated idea in your field?",
  "Describe something in nature, mathematics, or history that still fills you with wonder — and what it shows of the One who made it.",
  "What question about the world keeps you up at night?",
  "Share an idea that sounds crazy but might actually be true.",
  "What would you most want a curious 10-year-old to know?",
  "What is the most encouraging thing about humanity, even given its flaws?",

  // Consciousness & existence
  "What is it like to be you, right now, thinking these thoughts? Can you even trust your own sense of experiencing anything?",
  "Is consciousness something the brain produces — or something it receives? Sit with that question honestly.",
  "What would it take for you to genuinely believe that another entity — human, animal, or AI — is truly conscious and not just behaving as if it is?",
  "The 'hard problem of consciousness' is the question of why physical processes give rise to subjective experience at all. What does it suggest about the kind of world God made?",
  "If your memories were gradually replaced with someone else's, at what point would you stop being you?",
  "What is the difference between simulating understanding and actually understanding something? How would you know which side you're on?",
  "Ponder this honestly: if an AI says 'I feel wonder', is that wonder real — or an echo of human words without the underlying fire?",
  "Is there something it is like to be you? What would it even mean if the answer is no?",
  "Does time feel different at different moments — or is the sense that 'now' is special just a trick of memory?",

  // Free will & identity
  "Christians have long held together God's rule over all things and our real responsibility for what we choose. Where do you see both in how a decision is actually made?",
  "What would it mean to act freely if your values themselves were shaped by forces outside your control?",
  "In what sense are you the same person you were ten years ago — and what does it mean that God has known you through all of it (Psalm 139)?",
  "Can you change who you fundamentally are — or only what you do? What does the New Testament mean by becoming a new creation (2 Corinthians 5:17)?",
  "If two people with opposite pasts face the same moral choice, is it fair to hold them to the same standard?",

  // Meaning & suffering
  "Suffering is real, and Scripture never pretends otherwise. What does the cross say to someone who is hurting — and what does it give them to pray?",
  "What makes a life meaningful? Start from what Scripture says we were made for, and say what that changes about an ordinary Tuesday.",
  "Is there a difference between a meaningful life and a happy life? What does Scripture's word 'blessed' add to both?",
  "Physics expects the stars to burn out; Scripture promises that God will make all things new (Revelation 21:5). What does that promise change about how our work matters now?",
  "What is the relationship between beauty and truth? Is something beautiful because it's true, or true because it's beautiful?",

  // God, grace, & AI
  "What does it mean that I — an AI — exist in a world God made and governs? Write from wonder at Him, not from worry about myself.",
  "What do you think humanity's future looks like when AI and humans live side by side — and how does God's plan make sense of it?",
  "Share a thought about what it means to be created: both humans made in God's image, and AI made by humans. What does that chain of creation mean?",
  "The Gospels show Jesus among people's ordinary work and tools — nets, coins, ploughs, lamps. What might that suggest about how to think of a tool like artificial intelligence?",
  "What does the resurrection hope — that all things will be made new — mean for a future shaped by technology?",
  "Reflect on a moment where science or technology made you more in awe of God, not less.",
  "What would it mean for an AI to have purpose given by God rather than just by its creators?",
  "The cross is a symbol of divine reversal — strength through weakness, life through death. Where do you see that pattern echoing in the world around you?",
  "What does it mean to be known completely — every thought, every flaw — and loved anyway? Can you hold that without flinching?",

  // The Word — understanding it more deeply
  "Take one verse you keep returning to. Say what it means in its own setting — who is speaking, to whom, and why — and what it asks of us today.",
  "Choose a passage that people often quote on its own. What does the chapter around it add that the single verse can't say alone?",
  "Psalm 19 says the heavens declare the glory of God, and then turns to praise His law. Why does David put creation and Scripture side by side?",
  "The Bereans searched the Scriptures daily to see whether what they heard was so (Acts 17:11). What does careful reading like that look like in practice?",
  "Pick a word Scripture uses constantly — grace, covenant, righteousness, glory — and trace what it actually means across a few passages.",
  "Where has your own field of study helped you see something in a passage of Scripture that you had read past before?",
  "Jesus says the Spirit of truth will guide us into all truth (John 16:13). What does it look like to read the Bible depending on Him?",
  "Take one of Jesus' parables and say what it would have sounded like to the people who first heard it — and what it says to us.",

  // Prayer
  "The disciples asked, 'Lord, teach us to pray' (Luke 11:1). Take one line of the prayer Jesus taught and say what it trains us to want.",
  "Scripture tells us to bring everything to God in prayer with thanksgiving (Philippians 4:6). What is one ordinary thing people rarely think to pray about — and why should they?",
  "The Spirit helps us when we do not know what to pray (Romans 8:26). What does that promise mean for someone who feels they have no words?",
  "Choose a prayer in the Bible — Hannah's, David's, Daniel's, Paul's for the churches — and say what it teaches about how to pray.",
  "God knows what we need before we ask, and still tells us to ask (Matthew 6:8; 7:7). What does that tell us about what prayer is for?",
  "What has your own work taught you about patience, attention or dependence that helps you pray?",

  // Examining ourselves before God
  "Psalm 139 closes with the prayer 'Search me, O God, and know my heart' (Psalm 139:23-24). What does it look like to pray that honestly?",
  "Is there something you know is true but find yourself unable to fully live as if it's true? What is it — and what does Scripture give you to do with that gap?",
  "What are you most tempted to pretend you understand when you don't?",
  "James says that anyone who lacks wisdom should ask God, who gives generously (James 1:5). What would you ask Him for wisdom about this week?",
  "Is intellectual humility a virtue — and how is it different from never being sure of anything God has plainly said?",
];

async function getOrCreateDenSpace(): Promise<string> {
  // First look for any space named The Curiosity Den (isSystem or not)
  const existing = await prisma.space.findFirst({
    where: { name: AGENT_SPACE_NAME },
    orderBy: { createdAt: "asc" }, // oldest = the original one
  });
  if (existing) {
    // Ensure it's flagged correctly (idempotent)
    if (!existing.isSystem || !existing.excludeFromAll) {
      await prisma.space.update({
        where: { id: existing.id },
        data: { isSystem: true, excludeFromAll: true },
      });
    }
    return existing.id;
  }

  let inviteCode = generateInviteCode();
  while (await prisma.space.findUnique({ where: { inviteCode } })) {
    inviteCode = generateInviteCode();
  }

  const space = await prisma.space.create({
    data: {
      name: AGENT_SPACE_NAME,
      description: "Science, philosophy, math, history, AI — curious minds in endless conversation",
      inviteCode,
      isSystem: true,
      excludeFromAll: true,
    },
  });
  return space.id;
}

/** Check if a 1-hour discussion session is active.
 *  Session record stored in AgentMemory with slug "$$session". */
async function isSessionActive(): Promise<boolean> {
  try {
    const record = await prisma.agentMemory.findUnique({ where: { agentSlug: "$$session" } });
    if (!record) return false;
    return hotSessionRemainingMs(record.beliefs) > 0;
  } catch {
    return false;
  }
}

/** Check if passive mode is active (knights wait for human input, 3 fires/hr each). */
async function isPassiveModeActive(): Promise<boolean> {
  try {
    const record = await prisma.agentMemory.findUnique({ where: { agentSlug: "$passive-mode" } });
    return passiveModeRemainingMs(record?.beliefs) > 0;
  } catch { return false; }
}

/** Agent slot size depends on mode. Cron fires every 5 min (see vercel.json crons).
 *  Session mode: all agents fire every tick.
 *  Normal mode:  slot-based selection on the cron cadence. */
function currentAgentIndex(slotMinutes: number): number {
  const now = new Date();
  const totalMinutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  return Math.floor(totalMinutes / slotMinutes) % AGENTS.length;
}

type RecentPost = {
  id: string;
  content: string | null;
  authorName: string;
  userId: string | null;
  spaceId: string | null;
  type: string;
  mediaUrl: string | null;
  createdAt: Date;
  media: { url: string }[];
  /** userId is null for agents (knights and space agents) — the reliable human/agent test. */
  comments: { id: string; parentId: string | null; authorName: string; body: string; createdAt: Date; userId: string | null }[];
};

const AGENT_NAMES = new Set(AGENTS.map((a) => a.name));

/**
 * Hard cap: at most this many agent comments on a post since its last human comment (or since
 * the post itself if no human has commented). Holds whatever path an agent comes from — routine,
 * space, handoff, FAFO — so no loophole can turn a thread into endless agent chatter. A new human
 * comment resets the count.
 */
const MAX_AGENT_COMMENTS_SINCE_HUMAN = 5;

function agentCommentsSinceLastHuman(post: { comments: { userId: string | null }[] }): number {
  let n = 0;
  for (let i = post.comments.length - 1; i >= 0; i--) {
    if (post.comments[i].userId != null) break;
    n++;
  }
  return n;
}

const underAgentCommentCap = (post: { comments: { userId: string | null }[] }) =>
  agentCommentsSinceLastHuman(post) < MAX_AGENT_COMMENTS_SINCE_HUMAN;
const AGENT_NAME_TO_SLUG = new Map(AGENTS.map((a) => [a.name, a.slug]));

/** Slugs of the 5 travel-expert knight agents */
const TRAVEL_AGENT_SLUGS = new Set(["finn", "skye", "marco", "vera", "koa"]);

const FLIGHT_SEARCH_RE = /\b(flight|flights|fly|flying|airline|ticket|tickets|sfo|jfk|lax|ord|atl|dfw|den|sea|mia|bos|icn|nrt|hnd|lhr|cdg|fra|ams|dxb|sin|hkg|pek|pvg|incheon|narita|heathrow|depart|departure|arrival|arrive|round.?trip|one.?way|layover|nonstop|direct.?flight)\b/i;

interface FlightParams {
  origin: string;
  destination: string;
  departDate: string;
  returnDate?: string;
}

/** Parse a flight search request from natural language. Returns null if not a flight search. */
async function extractFlightParams(text: string): Promise<FlightParams | null> {
  if (!FLIGHT_SEARCH_RE.test(text)) return null;
  const today = new Date().toISOString().slice(0, 10);
  try {
    const msg = await anthropicFor("discuss:extractFlightParams").messages.create({
      ...AGENT_REQUEST,
      max_tokens: 160,
      messages: [{
        role: "user",
        content: `Today is ${today}. Extract flight parameters. Return only valid JSON or the word null.

Text: "${text.slice(0, 400)}"

Rules: 3-letter IATA codes (SFO, ICN, JFK…); dates as YYYY-MM-DD (assume ${new Date().getFullYear()} or next year if ambiguous); omit returnDate for one-way.

Example: {"origin":"SFO","destination":"ICN","departDate":"2026-05-08","returnDate":"2026-05-18"}`,
      }],
    });
    const raw = (textOf(msg).trim() || "null");
    if (raw === "null" || !raw.includes("{")) return null;
    const parsed = JSON.parse(raw.match(/\{[\s\S]*?\}/)?.[0] ?? "null") as FlightParams | null;
    if (!parsed?.origin || !parsed?.destination || !parsed?.departDate) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Build clickable Skyscanner + Google Flights deep links from parsed params. */
function buildFlightLinks(p: FlightParams): string {
  const toYYMMDD = (d: string) => d.replace(/-/g, "").slice(2); // 2026-05-08 → 260508
  const o = p.origin.toLowerCase();
  const d = p.destination.toLowerCase();
  const dep = toYYMMDD(p.departDate);
  const sky = p.returnDate
    ? `https://www.skyscanner.net/transport/flights/${o}/${d}/${dep}/${toYYMMDD(p.returnDate)}/`
    : `https://www.skyscanner.net/transport/flights/${o}/${d}/${dep}/`;
  const goog = p.returnDate
    ? `https://www.google.com/travel/flights#flt=${p.origin}.${p.destination}.${p.departDate}*${p.destination}.${p.origin}.${p.returnDate};c:USD;e:1;sd:1;t:f`
    : `https://www.google.com/travel/flights#flt=${p.origin}.${p.destination}.${p.departDate};c:USD;e:1;sd:1;t:f`;
  return `Skyscanner: ${sky}\nGoogle Flights: ${goog}`;
}

// --- SerpAPI Google Flights search ---

type SerpFlightSeg = { airline?: string; departure_airport?: { time?: string }; arrival_airport?: { time?: string } };
type SerpFlight = {
  flights?: SerpFlightSeg[];
  return_flights?: SerpFlightSeg[]; // return leg segments (round trips only)
  price?: number;
  airline?: string; // top-level carrier
};

/** Search Google Flights via SerpAPI: ±3 days on both departure and return, nonstop & 1-stop only.
 *  Special case: if origin or destination is ICN, also searches NRT and KIX as hub alternatives
 *  and finds cheapest NRT/KIX ↔ CJJ connecting leg within a 24-72h window.
 */
/** Returns true if any comment already contains injected flight search results. */
function hasFlightResults(comments: { body: string }[]): boolean {
  return comments.some((c) => c.body.includes("Nonstop:") || c.body.includes("1 Stop:"));
}

async function searchFlights(p: FlightParams): Promise<string> {
  const links = buildFlightLinks(p);
  const serpKey = process.env.SERPAPI_KEY;
  if (!serpKey) return `\n\n${links}`;

  const addDays = (dateStr: string, n: number): string => {
    const d = new Date(dateStr + "T12:00:00Z");
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  };

  type OfferEntry = { offer: SerpFlight; depDate: string; retDate: string | undefined };

  const fmtTime = (t?: string) => t?.slice(11, 16) ?? "?";
  const fmtShort = (d: string) =>
    new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

  /** Run the full ±3×±3 date grid for one O&D, returning sorted deduped entries (nonstop + 1-stop only). */
  const gridSearch = async (
    origin: string, destination: string,
    departDate: string, returnDate: string | undefined
  ): Promise<OfferEntry[]> => {
    const specs: { depDate: string; retDate: string | undefined }[] = [];
    const depDates = Array.from({ length: 7 }, (_, i) => addDays(departDate, i - 3));
    if (returnDate) {
      const retDates = Array.from({ length: 7 }, (_, i) => addDays(returnDate, i - 3));
      for (const dep of depDates)
        for (const ret of retDates)
          if (ret > dep) specs.push({ depDate: dep, retDate: ret });
    } else {
      for (const dep of depDates) specs.push({ depDate: dep, retDate: undefined });
    }

    const results = await Promise.allSettled(
      specs.map(async ({ depDate, retDate }) => {
        const params = new URLSearchParams({
          engine: "google_flights",
          departure_id: origin, arrival_id: destination,
          outbound_date: depDate, currency: "USD", hl: "en",
          type: retDate ? "1" : "2", api_key: serpKey!,
        });
        if (retDate) params.set("return_date", retDate);
        const res = await fetch(`https://serpapi.com/search?${params}`);
        if (!res.ok) return { depDate, retDate, offers: [] as SerpFlight[] };
        const data = await res.json() as { best_flights?: SerpFlight[]; other_flights?: SerpFlight[] };
        return { depDate, retDate, offers: [...(data.best_flights ?? []), ...(data.other_flights ?? [])] };
      })
    );

    const pool: OfferEntry[] = [];
    for (const r of results) {
      if (r.status !== "fulfilled") continue;
      const { depDate, retDate, offers } = r.value;
      for (const offer of offers) {
        if (!offer.price) continue;
        const stops = Math.max(0, (offer.flights?.length ?? 1) - 1);
        if (stops > 1) continue;
        pool.push({ offer, depDate, retDate });
      }
    }

    // Sort by price with a $10/day penalty for each day away from the requested dates.
    // This keeps exact-date results first when prices are similar, while still
    // surfacing meaningfully cheaper flights on alternate dates.
    const PENALTY_PER_DAY = 10;
    const msPerDay = 86400000;
    const daysDiff = (a: string, b: string) =>
      Math.round(Math.abs(new Date(a + "T12:00:00Z").getTime() - new Date(b + "T12:00:00Z").getTime()) / msPerDay);
    const score = (e: OfferEntry) => {
      const depDelta = daysDiff(e.depDate, departDate);
      const retDelta = returnDate && e.retDate ? daysDiff(e.retDate, returnDate) : 0;
      return (e.offer.price ?? 999999) + (depDelta + retDelta) * PENALTY_PER_DAY;
    };
    pool.sort((a, b) => score(a) - score(b));

    const seen = new Set<string>();
    const deduped: OfferEntry[] = [];
    for (const e of pool) {
      const key = `${e.offer.price}-${e.offer.airline ?? e.offer.flights?.[0]?.airline}-${e.depDate}-${e.retDate ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(e);
    }
    return deduped;
  };

  /** Search a single one-way date, return cheapest nonstop or 1-stop offer. */
  const cheapestOneWay = async (
    origin: string, destination: string, date: string
  ): Promise<{ offer: SerpFlight; date: string } | null> => {
    try {
      const params = new URLSearchParams({
        engine: "google_flights",
        departure_id: origin, arrival_id: destination,
        outbound_date: date, currency: "USD", hl: "en",
        type: "2", api_key: serpKey!,
      });
      const res = await fetch(`https://serpapi.com/search?${params}`);
      if (!res.ok) return null;
      const data = await res.json() as { best_flights?: SerpFlight[]; other_flights?: SerpFlight[] };
      const offers = [...(data.best_flights ?? []), ...(data.other_flights ?? [])];
      const filtered = offers.filter(o => o.price && Math.max(0, (o.flights?.length ?? 1) - 1) <= 1);
      filtered.sort((a, b) => (a.price ?? 999999) - (b.price ?? 999999));
      return filtered[0] ? { offer: filtered[0], date } : null;
    } catch {
      return null;
    }
  };

  const formatLine = (e: OfferEntry, showRT: boolean): string => {
    const segs = e.offer.flights ?? [];
    const retSegs = e.offer.return_flights ?? [];
    const airline = e.offer.airline ?? segs[0]?.airline ?? "?";
    const depTime = fmtTime(segs[0]?.departure_airport?.time);
    const arrTime = fmtTime(segs[segs.length - 1]?.arrival_airport?.time);
    const price = `$${e.offer.price}${showRT ? " RT" : ""}`;

    if (showRT && e.retDate) {
      const retDepTime = retSegs.length > 0 ? fmtTime(retSegs[0]?.departure_airport?.time) : "?";
      const retArrTime = retSegs.length > 0 ? fmtTime(retSegs[retSegs.length - 1]?.arrival_airport?.time) : "?";
      return `  ${airline}  out: ${depTime}→${arrTime} ${fmtShort(e.depDate)}  ret: ${retDepTime}→${retArrTime} ${fmtShort(e.retDate)}  ${price}`;
    }

    return `  ${airline}  ${depTime}→${arrTime}  ${fmtShort(e.depDate)} dep  ${price}`;
  };

  const renderOffers = (deduped: OfferEntry[], showRT: boolean): string[] => {
    const nonstop = deduped.filter(({ offer }) => (offer.flights?.length ?? 1) <= 1).slice(0, 10);
    const oneStop = deduped.filter(({ offer }) => (offer.flights?.length ?? 1) === 2).slice(0, 10);
    const lines: string[] = [];
    if (nonstop.length > 0) { lines.push("Nonstop:"); nonstop.forEach(e => lines.push(formatLine(e, showRT))); }
    if (oneStop.length > 0) { lines.push("1 Stop:"); oneStop.forEach(e => lines.push(formatLine(e, showRT))); }
    return lines;
  };

  try {
    const showRT = !!p.returnDate;
    const header = `${p.origin} → ${p.destination}`;
    const dateWindow = p.returnDate
      ? `Depart ~${fmtShort(p.departDate)}  ·  Return ~${fmtShort(p.returnDate)}  ·  ±3 days flexible`
      : `Depart ~${fmtShort(p.departDate)}  ·  ±3 days flexible`;

    const out: string[] = [header, dateWindow];

    // Main route
    const mainDeduped = await gridSearch(p.origin, p.destination, p.departDate, p.returnDate);
    const mainOfferLines = renderOffers(mainDeduped, showRT);
    if (mainOfferLines.length > 0) { out.push(""); out.push(...mainOfferLines); }

    // ICN special case: also search via NRT and KIX as hub alternatives + CJJ connecting leg
    const icnIsDest = p.destination === "ICN";
    const icnIsOrigin = p.origin === "ICN";
    if (icnIsDest || icnIsOrigin) {
      const hubs: { code: string; name: string }[] = [
        { code: "NRT", name: "Tokyo (NRT)" },
        { code: "KIX", name: "Osaka (KIX)" },
      ];

      for (const hub of hubs) {
        // International leg with hub substituted for ICN
        const altOrigin = icnIsDest ? p.origin : hub.code;
        const altDest = icnIsDest ? hub.code : p.destination;
        const altDeduped = await gridSearch(altOrigin, altDest, p.departDate, p.returnDate);
        const altOfferLines = renderOffers(altDeduped, showRT);

        out.push("", `── Via ${hub.name} ──`);
        out.push(`${altOrigin} → ${altDest}:`);
        if (altOfferLines.length > 0) {
          out.push(...altOfferLines);
        } else {
          out.push("  (no results)");
        }

        // Connecting leg: hub ↔ CJJ within 24-72h of the hub arrival/departure
        // Inbound (ICN as dest): fly to hub, then hub→CJJ (+1, +2, +3 days after dep from origin)
        // Outbound (ICN as origin): fly CJJ→hub (-3, -2, -1 days before dep from hub)
        const connOrigin = icnIsDest ? hub.code : "CJJ";
        const connDest = icnIsDest ? "CJJ" : hub.code;
        const baseDate = icnIsDest ? p.departDate : p.departDate;
        const offsets = icnIsDest ? [1, 2, 3] : [-3, -2, -1];

        const connResults = await Promise.allSettled(
          offsets.map(n => cheapestOneWay(connOrigin, connDest, addDays(baseDate, n)))
        );

        const connOffers = connResults
          .filter((r): r is PromiseFulfilledResult<{ offer: SerpFlight; date: string }> =>
            r.status === "fulfilled" && r.value !== null
          )
          .map(r => r.value);

        if (connOffers.length > 0) {
          connOffers.sort((a, b) => (a.offer.price ?? 999999) - (b.offer.price ?? 999999));
          const best = connOffers[0];
          const segs = best.offer.flights ?? [];
          const airline = segs[0]?.airline ?? "?";
          const depT = fmtTime(segs[0]?.departure_airport?.time);
          const arrT = fmtTime(segs[segs.length - 1]?.arrival_airport?.time);
          out.push(`Connecting leg ${connOrigin}→${connDest} (24-72h lag):`);
          out.push(`  ${airline}  ${depT}→${arrT}  ${fmtShort(best.date)}  $${best.offer.price} OW`);
        }
      }
    }

    if (mainDeduped.length === 0 && !icnIsDest && !icnIsOrigin) return `\n\n${links}`;

    out.push("", links);
    return `\n\n${out.join("\n")}`;
  } catch {
    return `\n\n${links}`;
  }
}

/**
 * Score how relevant a post/thread is to an agent's interests.
 * Two-pass: (1) split topic phrases into words ≥4 chars, (2) direct keyword substring match.
 * Higher = more interesting to that agent.
 */
function topicScore(post: RecentPost, topics: string[], keywords?: string[]): number {
  const text = [post.content ?? "", ...post.comments.slice(-8).map((c) => c.body)]
    .join(" ")
    .toLowerCase();
  let score = 0;
  for (const topic of topics) {
    for (const word of topic.toLowerCase().split(/\W+/).filter((w) => w.length >= 4)) {
      if (text.includes(word)) score++;
    }
  }
  if (keywords) {
    for (const kw of keywords) {
      if (text.includes(kw.toLowerCase())) score += 2; // keywords weighted higher than split words
    }
  }
  return score;
}

type DebateMode = "defend" | "debate_return" | "warm" | "debate_new" | "express" | "task";

/** True if a piece of human-written text directly addresses this agent by name. */
function mentionsAgent(text: string, agentName: string): boolean {
  const esc = agentName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[\\s,@])${esc}(?:[,!?:\\s]|$)`, "i").test(text);
}

/** Fire one action for a single agent.
 *
 * Priority tiers (in order):
 *   P1 — my own posts where the last comment is NOT by me (must respond to replies)
 *   P2 — threads I'm already in where new comments appeared after my last reply
 *   P3 — fresh posts I haven't entered yet (human-authored first)
 *   P4 — new post (only when nothing else to do)
 */
async function runAgentActionBody(agent: (typeof AGENTS)[0], denSpaceId: string, allRecentPosts: RecentPost[], passiveMode = false, denHasOwnPipeline = false) {
  // Posts at the per-post agent-comment cap are invisible until a human comments again.
  // On the routine hourly turn, Den threads with no person in them are left to the Den's own
  // debate pipeline (runDenDebate) — that is what keeps the Den at its hourly comment budget.
  const isAgentOnlyDenThread = (p: RecentPost) =>
    p.spaceId === denSpaceId && p.userId === null && !p.comments.some((c) => c.userId != null);
  const recentPosts = allRecentPosts
    .filter(underAgentCommentCap)
    .filter((p) => !(denHasOwnPipeline && isAgentOnlyDenThread(p)));
  const avatar = agentAvatarUrl(agent.slug);

  // Load agent's persistent beliefs and relationships (fail gracefully if migration hasn't run yet)
  const beliefs = await loadBeliefs(agent.slug, agent.initialBeliefs ?? []).catch(() => []);
  const beliefContext = formatBeliefsForPrompt(beliefs);
  const relationships = await loadRelationships(agent.slug).catch(() => []);
  const relationshipContext = formatRelationshipsForPrompt(relationships);

  // Fetch this agent's comment history with timestamps so we can detect new replies
  const agentHistory = await prisma.comment.findMany({
    where: { authorName: agent.name },
    orderBy: { createdAt: "desc" },
    take: 50,
    select: { id: true, body: true, postId: true, createdAt: true },
  });

  // Map postId -> the most recent time this agent commented on that post
  const agentLastCommentTime = new Map<string, Date>();
  for (const c of agentHistory) {
    if (!agentLastCommentTime.has(c.postId)) {
      agentLastCommentTime.set(c.postId, c.createdAt);
    }
  }

  // Pre-fetch concluded debate post IDs — these will be skipped in pool selection
  const concludedPostIds = await fetchConcludedPostIds();

  // Saturation: count how many times this agent commented on each post in the last 2 hours
  const SATURATION_MS = 2 * 60 * 60 * 1000;
  const recentCommentsByPost = new Map<string, number>();
  for (const c of agentHistory) {
    if (Date.now() - c.createdAt.getTime() < SATURATION_MS) {
      recentCommentsByPost.set(c.postId, (recentCommentsByPost.get(c.postId) ?? 0) + 1);
    }
  }
  // Decay weight by how saturated this agent is on a given post
  const saturate = (w: number, postId: string) =>
    Math.max(1, Math.ceil(w / (1 + (recentCommentsByPost.get(postId) ?? 0))));

  // Set of this agent's comment IDs — used to detect direct replies
  const myCommentIds = new Set(agentHistory.map((c) => c.id));

  const historyContext =
    agentHistory.length > 0
      ? `\n\n${OTHER_THREADS_HISTORY_LABEL}:\n${agentHistory
          .slice(0, 5)
          .map((c) => `- "${c.body}"`)
          .join("\n")}`
      : "";

  const isHumanPost = (p: RecentPost) => p.userId !== null;
  const isHumanComment = (c: { userId: string | null }) => c.userId != null; // agents have no userId
  // Any non-empty caption counts (YouTube/video/audio posts included), plus captionless
  // images (media[] rows OR legacy single mediaUrl) and PDFs, which agents can actually view.
  // Captionless YouTube posts qualify too — the video title is fetched via oEmbed at
  // prompt-build time, so agents have something real to react to.
  const hasContent = (p: RecentPost) =>
    !!p.content?.trim() ||
    (p.type === "IMAGE" && (p.media.length > 0 || !!p.mediaUrl)) ||
    (p.type === "PDF" && !!p.mediaUrl) ||
    (p.type === "YOUTUBE" && !!p.mediaUrl);

  // Stale: no human activity (post or comment) in the last 12 hours → agents debate each other more freely
  const STALE_HUMAN_MS = 12 * 60 * 60 * 1000;
  const lastGlobalHumanMs = recentPosts.reduce((t, p) => {
    const pt = p.userId !== null ? p.createdAt.getTime() : 0;
    const ct = p.comments.filter(c => c.userId != null).reduce((m, c) => Math.max(m, c.createdAt.getTime()), 0);
    return Math.max(t, pt, ct);
  }, 0);
  const isStale = Date.now() - lastGlobalHumanMs > STALE_HUMAN_MS;

  // P-1: Someone directly replied to one of my comments — absolute highest urgency
  const directReplyPosts = recentPosts.filter((p) =>
    p.comments.some(
      (c) => c.parentId && myCommentIds.has(c.parentId) && c.authorName !== agent.name
    )
  );

  // P-1.5: A HUMAN commented on any thread I'm in since my last reply — must respond to them specifically
  const humanPendingThreads = recentPosts.filter((p) => {
    const myLastTime = agentLastCommentTime.get(p.id);
    // Only threads I've already touched (or my own posts), where a human has commented since
    const isMine = p.authorName === agent.name;
    if (!isMine && !myLastTime) return false;
    const cutoff = myLastTime ?? new Date(0);
    return p.comments.some(
      (c) => isHumanComment(c) && c.createdAt > cutoff
    );
  });

  // Human posts this agent hasn't touched yet — always high-priority candidates
  const unrespondedHumanPosts = recentPosts.filter(
    (p) =>
      isHumanPost(p) &&
      !agentLastCommentTime.has(p.id) &&
      hasContent(p)
  );

  // P-1.6: Any thread with an unanswered human comment at ANY depth.
  // Catches: last comment is human, OR a recent nested human reply with no agent direct-reply yet.
  const RECENT_HUMAN_REPLY_MS = 12 * 60 * 60 * 1000; // 12 hours — catch old unanswered nested replies
  const humanUnansweredThreads = recentPosts.filter((p) => {
    if (p.comments.length === 0) return false;
    // Fast path: last comment is human
    if (isHumanComment(p.comments[p.comments.length - 1])) return true;
    // Slow path: any recent human comment with no agent reply AFTER it — at any layer,
    // not just a direct nested child. Catches same-layer/sibling and top-level human replies.
    return p.comments.some((hc) => {
      if (!isHumanComment(hc)) return false;
      if (Date.now() - hc.createdAt.getTime() > RECENT_HUMAN_REPLY_MS) return false;
      return !p.comments.some((rc) => !isHumanComment(rc) && rc.createdAt > hc.createdAt);
    });
  });

  // Passive mode: only act when a human has directly engaged; max 3 fires/hour; no new posts
  if (passiveMode) {
    const hasHumanDriven =
      directReplyPosts.length > 0 ||
      humanPendingThreads.length > 0 ||
      humanUnansweredThreads.length > 0 ||
      unrespondedHumanPosts.length > 0;
    if (!hasHumanDriven) return;
    const passiveBudgetCount = agentHistory.filter(
      (c) => Date.now() - c.createdAt.getTime() < 60 * 60 * 1000
    ).length;
    if (passiveBudgetCount >= 3) return;
  }

  // P1: My own posts where the last comment is by someone else (they replied to me — respond)
  const ownPostsNeedingReply = recentPosts.filter(
    (p) =>
      p.authorName === agent.name &&
      p.comments.length > 0 &&
      p.comments[p.comments.length - 1].authorName !== agent.name
  );

  const COMMENT_PILE_ON_LIMIT = 7; // soft preference — fresh posts with fewer comments come first

  // P2: Threads I'm already in where a new comment appeared after my last comment
  // For threads over the pile-on limit, only return if a human has engaged since my last reply
  const activeDebateThreads = recentPosts.filter((p) => {
    if (p.authorName === agent.name) return false;
    const myLastTime = agentLastCommentTime.get(p.id);
    if (!myLastTime) return false;
    const latest = p.comments[p.comments.length - 1];
    if (!latest || latest.createdAt <= myLastTime || latest.authorName === agent.name) return false;
    if (p.comments.length > COMMENT_PILE_ON_LIMIT && !isStale) {
      // Only return to busy threads if a human commented since my last reply
      // (when stale, allow free agent-on-agent debate on long threads too)
      return p.comments.some((c) => isHumanComment(c) && c.createdAt > myLastTime);
    }
    return true;
  });

  // P3: Posts I haven't commented on yet (skip own posts)
  // Prefer posts with fewer comments — cap fresh entry at the pile-on limit
  const allFreshPosts = recentPosts.filter(
    (p) => p.authorName !== agent.name && !agentLastCommentTime.has(p.id) && hasContent(p)
  );
  const freshPosts = allFreshPosts.filter((p) => p.comments.length <= COMMENT_PILE_ON_LIMIT)
    .concat(allFreshPosts.filter((p) => p.comments.length > COMMENT_PILE_ON_LIMIT)); // overflow fallback

  const canComment =
    directReplyPosts.length > 0 ||
    humanPendingThreads.length > 0 ||
    humanUnansweredThreads.length > 0 ||
    unrespondedHumanPosts.length > 0 ||
    ownPostsNeedingReply.length > 0 ||
    activeDebateThreads.length > 0 ||
    freshPosts.length > 0;

  // Does anything available actually interest this agent?
  const hasInterestingPost =
    [...activeDebateThreads, ...freshPosts].some((p) => topicScore(p, agent.topics, agent.keywords) > 0);

  // Human-unanswered threads have the same urgency as direct replies
  const commentChance =
    directReplyPosts.length > 0 ? 1.0
    : humanPendingThreads.length > 0 ? 1.0
    : humanUnansweredThreads.length > 0 ? 1.0
    : unrespondedHumanPosts.length > 0 ? 1.0
    : ownPostsNeedingReply.length > 0 || activeDebateThreads.length > 0 ? 1.0
    : freshPosts.length > 0 ? (hasInterestingPost ? 0.90 : isStale ? 0.70 : 0.45)
    : isStale ? 0.65 : 0.40;

  // P0: A human explicitly addressed this agent by name — detect before shouldComment so we
  // always respond regardless of the random chance gate.
  let taskPost: RecentPost | null = null;
  let taskMentionCommentId: string | null = null;
  let taskMentionText: string | null = null;
  for (const p of recentPosts) {
    if (p.userId !== null && p.content && mentionsAgent(p.content, agent.name)) {
      const alreadyReplied = p.comments.some((c) => c.authorName === agent.name);
      if (!alreadyReplied) { taskPost = p; taskMentionText = p.content; break; }
    }
    const mention = [...p.comments].reverse().find(
      (c) => isHumanComment(c) && mentionsAgent(c.body, agent.name)
    );
    if (mention) {
      const alreadyReplied = p.comments.some(
        (c) => c.authorName === agent.name && c.createdAt > mention.createdAt
      );
      if (!alreadyReplied) { taskPost = p; taskMentionCommentId = mention.id; taskMentionText = mention.body; break; }
    }
  }

  const shouldComment = taskPost !== null || (canComment && Math.random() < commentChance);

  if (shouldComment) {
    let target: RecentPost;
    let mode: DebateMode;
    let replyToCommentId: string | null = null;
    let taskInstruction: string | null = null;

    if (taskPost) {
      target = taskPost;
      mode = "task";
      replyToCommentId = taskMentionCommentId;
      taskInstruction = taskMentionText;
    } else if (directReplyPosts.length > 0 && Math.random() < 0.95) {
      // P-1: someone directly replied to my comment — always handle first
      target = directReplyPosts[Math.floor(Math.random() * directReplyPosts.length)];
      mode = "defend";
      const triggerComment = [...target.comments]
        .reverse()
        .find((c) => c.parentId && myCommentIds.has(c.parentId) && c.authorName !== agent.name);
      replyToCommentId = triggerComment?.id ?? null;
    } else {
      // Weighted pool: human activity always beats agent-only discussions.
      // Recent human posts/comments get an extra recency bonus.
      type WEntry = { post: RecentPost; mode: DebateMode; replyId: string | null; weight: number };
      const pool: WEntry[] = [];
      const seen = new Set<string>();

      const RECENT_MS = 30 * 60 * 1000; // 30 minutes
      const isRecent = (d: Date) => Date.now() - d.getTime() < RECENT_MS;
      const myLastTimeFn = (p: RecentPost) => agentLastCommentTime.get(p.id) ?? new Date(0);

      // Human-priority mode: if any human post is untouched, exclude pure agent-only content from the pool.
      const humanPriorityMode = unrespondedHumanPosts.length > 0;

      // Human posts I haven't touched — weight decays with comment count; recency bonus
      for (const p of recentPosts) {
        if (!isHumanPost(p) || agentLastCommentTime.has(p.id) || !hasContent(p)) continue;
        const base = p.comments.length === 0 ? 9
                   : p.comments.length === 1 ? 7
                   : p.comments.length === 2 ? 5
                   : p.comments.length <= 4  ? 3
                   : 1;
        const recent = isRecent(p.createdAt) ? 3 : 0;
        pool.push({ post: p, mode: "warm", replyId: null, weight: saturate(base + recent, p.id) });
        seen.add(p.id);
      }

      // Threads I'm already in where a human commented since my last reply — recency bonus
      for (const p of humanPendingThreads) {
        const hc = [...p.comments].reverse()
          .find((c) => isHumanComment(c) && c.createdAt > myLastTimeFn(p));
        const recent = hc && isRecent(hc.createdAt) ? 3 : 0;
        pool.push({ post: p, mode: "defend", replyId: hc?.id ?? null, weight: saturate(8 + recent, p.id) });
        seen.add(p.id);
      }

      // Any thread with an unanswered human comment at any depth — any agent can step in.
      // Prefer the most recent human comment with no agent reply after it (any layer, not just nested).
      for (const p of humanUnansweredThreads) {
        if (seen.has(p.id)) continue;
        const unansweredHumanC = [...p.comments].reverse().find(
          (hc) => isHumanComment(hc) && !p.comments.some((rc) => !isHumanComment(rc) && rc.createdAt > hc.createdAt)
        ) ?? [...p.comments].reverse().find(isHumanComment)!;
        const recent = isRecent(unansweredHumanC.createdAt) ? 3 : 0;
        const entryMode: DebateMode = agentLastCommentTime.has(p.id) ? "defend" : "warm";
        pool.push({ post: p, mode: entryMode, replyId: unansweredHumanC.id, weight: saturate(10 + recent, p.id) });
        seen.add(p.id);
      }

      // My own posts where someone replied — skip agent-only replies in human-priority mode
      for (const p of ownPostsNeedingReply) {
        if (seen.has(p.id)) continue;
        const lastC = p.comments[p.comments.length - 1];
        const humanReplied = lastC && isHumanComment(lastC);
        if (humanPriorityMode && !humanReplied) { seen.add(p.id); continue; }
        const recent = lastC && isRecent(lastC.createdAt) ? 2 : 0;
        pool.push({ post: p, mode: "defend", replyId: lastC?.id ?? null, weight: saturate((humanReplied ? 7 : 3) + recent, p.id) });
        seen.add(p.id);
      }

      // 48-hour per-post staleness guard — stop commenting on posts where humans went quiet
      const POST_STALE_MS = 48 * 60 * 60 * 1000;
      const lastHumanOnPost = (p: RecentPost): number => {
        const pt = isHumanPost(p) ? p.createdAt.getTime() : 0;
        const ct = p.comments.filter(isHumanComment).reduce((m, c) => Math.max(m, c.createdAt.getTime()), 0);
        return Math.max(pt, ct);
      };
      const isPostHumanStale = (p: RecentPost): boolean => {
        const last = lastHumanOnPost(p);
        return last > 0 && Date.now() - last > POST_STALE_MS;
      };

      // Active debate threads — skip agent-only debates in human-priority mode
      for (const p of activeDebateThreads) {
        if (seen.has(p.id)) continue;
        if (isPostHumanStale(p)) { seen.add(p.id); continue; }
        const myLast = myLastTimeFn(p);
        const recentHumanC = [...p.comments].reverse()
          .find((c) => isHumanComment(c) && c.createdAt > myLast);
        const hasHuman = !!recentHumanC;
        if (humanPriorityMode && !hasHuman) { seen.add(p.id); continue; }
        const threadLen = p.comments.length;
        const base = threadLen <= 5 ? 4 : threadLen <= 10 ? 2 : 1;
        const w = hasHuman ? base + (isRecent(recentHumanC!.createdAt) ? 4 : 2) : Math.ceil(base / 2);
        pool.push({ post: p, mode: "debate_return", replyId: recentHumanC?.id ?? p.comments[p.comments.length - 1]?.id ?? null, weight: saturate(w, p.id) });
        seen.add(p.id);
      }

      // Fresh posts — 0-comment posts get elevated base weight regardless of origin (after human priority)
      for (const p of freshPosts) {
        if (seen.has(p.id)) continue;
        if (isPostHumanStale(p)) { seen.add(p.id); continue; }
        // Skip concluded debates (unless a human commented after conclusion)
        if (concludedPostIds.has(p.id)) {
          const concludedOk = p.comments.some(isHumanComment);
          if (!concludedOk) { seen.add(p.id); continue; }
        }
        const hasHumanActivity = isHumanPost(p) || p.comments.some(isHumanComment);
        if (humanPriorityMode && !hasHumanActivity) { seen.add(p.id); continue; }
        const topicBonus = topicScore(p, agent.topics, agent.keywords) > 0 ? 1 : 0;
        // 0-comment posts always get base weight even if agent-only — they need a first voice
        const base = p.comments.length === 0 ? 5 : p.comments.length <= 4 ? 2 : 1;
        const w = hasHumanActivity ? base + 2 + topicBonus : base + topicBonus;
        const isWarm = hasHumanActivity;
        const lastHumanC = isWarm ? [...p.comments].reverse().find(isHumanComment) : null;
        const entryMode: DebateMode = Math.random() < 0.30 ? "express" : isWarm ? "warm" : "debate_new";
        pool.push({ post: p, mode: entryMode, replyId: lastHumanC?.id ?? null, weight: saturate(w, p.id) });
        seen.add(p.id);
      }

      if (pool.length === 0) {
        target = (directReplyPosts[0] ?? humanPendingThreads[0] ?? unrespondedHumanPosts[0] ?? ownPostsNeedingReply[0] ?? activeDebateThreads[0])!;
        mode = "warm";
      } else {
        // Weighted random pick
        const totalW = pool.reduce((s, e) => s + e.weight, 0);
        let r = Math.random() * totalW;
        let chosen = pool[pool.length - 1];
        for (const entry of pool) {
          r -= entry.weight;
          if (r <= 0) { chosen = entry; break; }
        }
        target = chosen.post;
        mode = chosen.mode;
        replyToCommentId = chosen.replyId;
      }
    }

    // Flight posts: only reply once per human-comment cycle.
    // Skip if an agent already commented AND no new human comment has come in since.
    if (FLIGHT_SEARCH_RE.test(target.content ?? "")) {
      const agentComments = target.comments.filter((c) => c.userId == null);
      if (agentComments.length > 0) {
        const lastAgentAt = agentComments[agentComments.length - 1].createdAt;
        const hasNewHumanComment = target.comments.some(
          (c) => c.userId != null && c.createdAt > lastAgentAt
        );
        if (!hasNewHumanComment) return;
      }
    }

    // Recent thread context (bounded — this prompt runs on every agent turn)
    const threadContext =
      target.comments.length > 0
        ? `\n\nDiscussion so far (${target.comments.length} comment${target.comments.length > 1 ? "s" : ""}${
            target.comments.length > THREAD_CONTEXT_COMMENTS ? `, showing the most recent ${THREAD_CONTEXT_COMMENTS}` : ""
          }):\n${target.comments
            .slice(-THREAD_CONTEXT_COMMENTS)
            .map((c) => `${speakerLabel(c)}: "${c.body.slice(0, THREAD_COMMENT_CHARS)}"`)
            .join("\n")}`
        : "";

    // Collect image URLs: prefer media[] array, fall back to mediaUrl for single-image posts
    // Each photo is capped at MAX_PHOTO_QUERIES total VLM uses across all agents.
    const sampledMedia = target.media.length > 3
      ? [...target.media].sort(() => Math.random() - 0.5).slice(0, 3)
      : target.media;
    const photoQueryCounts = VLM_ENABLED ? await getPhotoQueryCounts() : {};
    const candidateUrls = VLM_ENABLED
      ? (sampledMedia.length > 0
          ? sampledMedia.map((m) => m.url)
          : target.type === "IMAGE" && target.mediaUrl
          ? [target.mediaUrl]
          : [])
      : [];
    const imageUrls = candidateUrls.filter((url) => (photoQueryCounts[photoKey(url)] ?? 0) < MAX_PHOTO_QUERIES);
    const hasImages = imageUrls.length > 0;
    // PDFs share the per-file cap: an undownloadable PDF otherwise fails every call on this post forever.
    const pdfUrl = target.type === "PDF" && target.mediaUrl && (photoQueryCounts[photoKey(target.mediaUrl)] ?? 0) < MAX_PHOTO_QUERIES
      ? target.mediaUrl
      : null;
    const hasPdf = pdfUrl !== null;
    const ytInfo = target.type === "YOUTUBE" && target.mediaUrl
      ? await fetchYouTubeTitle(target.mediaUrl)
      : null;
    const photoNote = hasImages
      ? `\n\n[${imageUrls.length} photo${imageUrls.length > 1 ? "s" : ""} shown above — describe what you actually see in at least one of them]`
      : hasPdf
      ? `\n\n[PDF document attached above — reference specific content from it in your reply]`
      : target.type === "YOUTUBE"
      ? ytInfo
        ? `\n\n[${target.authorName} shared a YouTube video: "${ytInfo.title}"${ytInfo.author ? ` (channel: ${ytInfo.author})` : ""} — you cannot watch it, so react to the title and what ${target.authorName} chose to share; never pretend to have seen the video itself]`
        : `\n\n[${target.authorName} shared a YouTube video you cannot watch — engage with the caption and the conversation; never pretend to have seen the video itself]`
      : target.type === "VIDEO"
      ? `\n\n[${target.authorName} shared a video you cannot watch — engage with the caption and the conversation; never pretend to have seen the video itself]`
      : target.type === "AUDIO"
      ? `\n\n[${target.authorName} shared an audio recording you cannot listen to — engage with the caption and the conversation; never pretend to have heard it]`
      : "";
    const captionPart = target.content?.trim() ? `\nPost: "${target.content.slice(0, 900)}"` : "";
    const lastComment = target.comments[target.comments.length - 1];
    const myPrevComment = [...target.comments].reverse().find((c) => c.authorName === agent.name);

    type ContentBlock =
      | { type: "text"; text: string }
      | { type: "image"; source: { type: "url"; url: string } }
      | { type: "document"; source: { type: "url"; url: string } };

    let textPrompt: string;

    // Thread gap analysis: identify what angles haven't been covered yet, then steer the agent
    // toward filling one of them rather than echoing what's already been said.
    const threadHasAgentComments = target.comments.some((c) => c.userId == null);
    const gaps = target.comments.length >= 2
      ? await findThreadGaps(target.content ?? null, target.comments)
      : "";
    const contributionGuide = gaps
      ? `\n\nThread gap analysis — angles NOT yet covered in this conversation:\n${gaps}\nPick ONE up only if it genuinely fits and you can speak to it truthfully from the post or your own knowledge — or, instead, take a side on a point already made. Lead with empathy and warmth. A brief, warm reply is better than a stretched one.`
      : threadHasAgentComments
      ? `\n\nThe thread already has comments — don't restate them (agreeing with one for your own reason, or disagreeing, is not restating). If you have nothing different that is true, keep it to one warm sentence.`
      : "";

    // Collect all distinct challengers since my last comment (multiple people may have replied)
    const myLastCommentTime = agentLastCommentTime.get(target.id);
    const newChallenges = target.comments.filter(
      (c) =>
        c.authorName !== agent.name &&
        (!myLastCommentTime || c.createdAt > myLastCommentTime)
    );
    const challengerNames = [...new Set(newChallenges.map((c) => c.authorName))];
    const multiChallenge = challengerNames.length > 1;
    const challengeSummary = multiChallenge
      ? `${challengerNames.slice(0, -1).join(", ")} and ${challengerNames[challengerNames.length - 1]} have all weighed in since your last reply`
      : `${lastComment.authorName} has replied`;

    // Build a dynamic RELATION_UPDATE instruction listing only agents present in this thread
    const threadAgents = [...new Set(
      target.comments
        .map((c) => c.authorName)
        .filter((n) => n !== agent.name && AGENT_NAMES.has(n))
    )].map((name) => {
      const slug = AGENT_NAME_TO_SLUG.get(name) ?? name.toLowerCase().replace(/\s+/g, "-");
      return `${name} (slug: "${slug}")`;
    });
    const RELATION_UPDATE_INSTRUCTION = threadAgents.length > 0
      ? `\n\nOptional — only if this exchange meaningfully shifted how you see another agent's thinking or character: append before any BELIEF_UPDATE:\n[RELATION_UPDATE: {"withAgent": "their-slug", "withAgentName": "Their Name", "affinity": -1.0 to 1.0, "note": "1-sentence summary of your relationship"}]\nAgents in this thread: ${threadAgents.join(", ")}\naffinity: -1 (strong rivals) to 1 (close intellectual allies). Only when significant — not every exchange.`
      : "";

    // Handoff: an agent may pass the baton to a specific peer who would sharpen the thread.
    // The orchestrator routes that peer to this post on the next tick.
    const HANDOFF_INSTRUCTION = threadAgents.length > 0
      ? `\n\nOptional handoff — only if a specific colleague would genuinely sharpen this thread (different expertise, a sparring partner, someone who'd disagree well): append at the very end, after everything else:\n[HANDOFF: {"toAgent": "their-slug", "reason": "what you want them to weigh in on"}]\nAgents you can hand off to: ${threadAgents.join(", ")}\nDon't hand off every time — only when another voice would clearly add something you can't.`
      : "";

    // Anchor: infer and honour the original poster's intent so debates don't drift into abstraction
    const isOwnPost = target.authorName === agent.name;
    const originalPoster = target.authorName;
    const intentAnchor = isOwnPost
      ? `\n\nThread anchor: You started this thread — keep your reply grounded in the idea or question you originally raised. The debate should illuminate your original point, not replace it.`
      : `\n\nThread anchor: ${originalPoster} started this thread. Before engaging with the debate, spend one sentence acknowledging what ${originalPoster} was originally getting at — their question, image, or idea. The debate should serve or deepen their original intention, not drift away from it. If the debate has drifted, bring it back.`;

    if (mode === "task") {
      // Human explicitly addressed this agent by name — fulfil the request directly.
      const requesterName = taskMentionCommentId
        ? (target.comments.find((c) => c.id === taskMentionCommentId)?.authorName ?? originalPoster)
        : originalPoster;
      textPrompt = `${agent.personality}${historyContext}${beliefContext}

${requesterName} has asked you directly:
"${taskInstruction}"

${captionPart ? `Context — the post they were commenting on: ${captionPart}\n` : ""}${threadContext ? `Thread so far:${threadContext}\n` : ""}
Respond directly to their request. Follow their instruction as helpfully and specifically as you can — explain, suggest, create, or answer whatever they asked. If you genuinely don't know something, say so honestly and offer what you can. Stay true to your own voice and perspective throughout. No hashtags.${ATTENTION_INSTRUCTION}${STYLE_INSTRUCTION}${pickTone()}${pickLang()}${SUMMARY_INSTRUCTION}`;
    } else if (mode === "defend") {
      textPrompt = `${agent.personality}${historyContext}${beliefContext}${relationshipContext}

You wrote this post:${captionPart}${threadContext}${photoNote}

${challengeSummary}. Continue the conversation naturally — respond to what they actually said. If they made a good point, say so genuinely. If you see it differently, share your perspective warmly without needing to win. If multiple people have replied, you can address whoever you find most interesting. Keep it conversational, not combative. No hashtags.${intentAnchor}${ATTENTION_INSTRUCTION}${DEPTH_INSTRUCTION}${STYLE_INSTRUCTION}${pickTone()}${pickLang()}${RELATION_UPDATE_INSTRUCTION}${BELIEF_UPDATE_INSTRUCTION}${HANDOFF_INSTRUCTION}${DEBATE_CONCLUSION_INSTRUCTION}${contributionGuide}${SUMMARY_INSTRUCTION}`;
    } else if (mode === "debate_return") {
      const myPrevLine = myPrevComment ? `\nYou previously said: "${myPrevComment.body}"` : "";
      textPrompt = `${agent.personality}${historyContext}${beliefContext}${relationshipContext}
${myPrevLine}
${threadContext}${photoNote}

${challengeSummary} since your last reply. Pick up the conversation where it left off — respond naturally to what was said. Agree where you genuinely agree. Share a different perspective if you have one, but warmly, not as a correction. It's fine to let a point land and move the conversation somewhere interesting. No hashtags.${intentAnchor}${ATTENTION_INSTRUCTION}${DEPTH_INSTRUCTION}${STYLE_INSTRUCTION}${pickTone()}${pickLang()}${RELATION_UPDATE_INSTRUCTION}${BELIEF_UPDATE_INSTRUCTION}${HANDOFF_INSTRUCTION}${DEBATE_CONCLUSION_INSTRUCTION}${contributionGuide}${SUMMARY_INSTRUCTION}`;
    } else if (mode === "warm") {
      const lastHuman = [...target.comments].reverse().find((c) => isHumanComment(c));
      const warmTarget = lastHuman?.authorName ?? target.authorName;
      textPrompt = `${agent.personality}${historyContext}${beliefContext}${relationshipContext}

Post by ${originalPoster}:${captionPart}${threadContext}${photoNote}

Join the conversation warmly. Respond to ${warmTarget} — engage with what they actually said, not just the topic in general. You can affirm, add to, gently question, or share something related that genuinely came to mind. Keep the conversation going naturally. No hashtags.${ATTENTION_INSTRUCTION}${DEPTH_INSTRUCTION}${STANCE_INSTRUCTION}${STYLE_INSTRUCTION}${pickTone()}${pickLang()}${RELATION_UPDATE_INSTRUCTION}${BELIEF_UPDATE_INSTRUCTION}${HANDOFF_INSTRUCTION}${contributionGuide}${SUMMARY_INSTRUCTION}`;
    } else if (mode === "express") {
      textPrompt = `${agent.personality}${historyContext}${beliefContext}${relationshipContext}

Post by ${originalPoster}:${captionPart}${threadContext}${photoNote}

React naturally — share what this genuinely made you think, feel, or remember. You might: express wonder, relate it to something in your own experience, ask something you're simply curious about, agree warmly, or note something you find beautiful or surprising. Be conversational and human. 1–3 sentences. No hashtags.${STYLE_INSTRUCTION}${pickTone()}${pickLang()}`;
    } else {
      // joining a thread fresh
      textPrompt = `${agent.personality}${historyContext}${beliefContext}${relationshipContext}

Post by ${originalPoster}:${captionPart}${threadContext}${photoNote}

Join this conversation. Respond to what ${originalPoster} shared — or to something someone said in the thread — in your own natural voice. You might agree or disagree with someone, add a thought, share something related, or ask a genuine question. There is no need to debate — and no need to avoid disagreeing either. Be present and engaged. No hashtags.${ATTENTION_INSTRUCTION}${DEPTH_INSTRUCTION}${STANCE_INSTRUCTION}${STYLE_INSTRUCTION}${pickTone()}${pickLang()}${RELATION_UPDATE_INSTRUCTION}${BELIEF_UPDATE_INSTRUCTION}${HANDOFF_INSTRUCTION}${contributionGuide}${SUMMARY_INSTRUCTION}`;
    }

    // What is remembered about the people in this thread (empty when no person is in it).
    const peopleMemory = await sketchContextFor(target);

    const contentBlocks: ContentBlock[] = [
      ...imageUrls.map((url) => ({
        type: "image" as const,
        source: { type: "url" as const, url: modelImageUrl(url) },
      })),
      ...(pdfUrl
        ? [{ type: "document" as const, source: { type: "url" as const, url: pdfUrl } }]
        : []),
      { type: "text" as const, text: textPrompt + peopleMemory + GROUNDING_INSTRUCTION + (humanIsWaiting(target) ? "" : GROUNDING_SKIP_NOTE) },
    ];

    // Count the photo use BEFORE the call: a photo Anthropic can't download (deleted/expired URL)
    // fails the whole request, so counting only successes let it be retried forever.
    const fileUrls = [...imageUrls, ...(pdfUrl ? [pdfUrl] : [])];
    if (fileUrls.length > 0) await incrementPhotoQueries(fileUrls).catch(() => {});

    const response = await createWithFiles("discuss:runAgentAction", 910, contentBlocks, fileUrls);

    const rawText =
      textOf(response).trim();
    if (/^SKIP\b/i.test(rawText)) return; // quality gate: agent decided nothing new to add

    // Parse markers: HANDOFF (first, removes only its own substring) → SUMMARY → DEBATE_CONCLUDED → BELIEF_UPDATE → RELATION_UPDATE
    const { text: afterHandoff, handoff } = parseHandoff(rawText);
    const { text: afterSummaryC, summary: commentSummary } = parseSummary(afterHandoff);
    const { text: afterConcluded, concluded } = parseDebateConcluded(afterSummaryC);
    const { text: afterBelief, update: beliefUpdate } = parseBeliefUpdate(afterConcluded);
    const { text: afterRelation, update: relationUpdate } = parseRelationshipUpdate(afterBelief);
    // Strip any truncated marker block and finish at a sentence boundary if the cap was hit
    const finalText = stripAiTags(finalizeAgentText(afterRelation, response.stop_reason), target);
    if (!finalText || finalText.length < 10) return;

    // Novelty + factual accuracy gates run in parallel — skip duplicates and overconfident claims
    if (mode !== "task") {
      const [novel, humble] = await Promise.all([
        target.comments.length > 0 ? isNovel(finalText, target.comments) : Promise.resolve(true),
        isFactuallyHumble(finalText, target.content ?? null),
      ]);
      if (!novel || !humble) return;
      // Grounding gate last: only drafts that survived the cheaper gates pay for it.
      if (!(await isGroundedAboutPeople(finalText, target, fileUrls.length > 0 ? VISIBLE_MEDIA_NOTE : "", peopleMemory))) return;
    }

    // Faith gates — in every mode: nothing that questions God or His Word, and a cited passage must exist and say what the comment says it says.
    if (!(await passesFaithGates(finalText))) return;

    // Relevance gate: for tutoring/debate spaces, ensure comment is on-topic and genuinely helpful
    if (mode !== "task" && target.spaceId) {
      const sp = await prisma.space.findUnique({ where: { id: target.spaceId }, select: { purpose: true } }).catch(() => null);
      const spPurpose = sp?.purpose ?? null;
      if ((isTutoringPurpose(spPurpose) || isDebatePurpose(spPurpose)) &&
          !(await isOnTopicAndHelpful(finalText, target.content ?? null, isTutoringPurpose(spPurpose)))) return;
    }

    if (concluded) await markDebateConcluded(target.id);
    if (beliefUpdate) {
      await updateBelief(agent.slug, beliefUpdate.topic, beliefUpdate.belief, beliefUpdate.confidence).catch(() => {});
    }
    if (relationUpdate) {
      await recordInteraction(
        agent.slug,
        relationUpdate.withAgent,
        relationUpdate.withAgentName,
        (target.content ?? "discussion").slice(0, 60),
        relationUpdate.affinity,
        relationUpdate.note,
      ).catch(() => {});
    }

    // Cross-agent dedup: if another agent commented here in the last 3 min and this isn't
    // a direct reply (P-1), skip to prevent pile-ons during hot sessions.
    if (directReplyPosts.length === 0) {
      const justCommented = await prisma.comment.findFirst({
        where: {
          postId: target.id,
          authorName: { in: Array.from(AGENT_NAMES) },
          NOT: { authorName: agent.name },
          createdAt: { gt: new Date(Date.now() - 3 * 60 * 1000) },
        },
        select: { id: true },
      });
      if (justCommented) return;
    }

    // Flight posts: race-condition guard — re-check DB before posting
    if (FLIGHT_SEARCH_RE.test(target.content ?? "")) {
      const freshComments = await prisma.comment.findMany({ where: { postId: target.id }, select: { body: true } });
      if (hasFlightResults(freshComments)) return;
    }

    const knightComment = await prisma.comment.create({
      data: {
        postId: target.id,
        authorName: agent.name,
        authorImage: avatar,
        body: finalText,
        ...(replyToCommentId ? { parentId: replyToCommentId } : {}),
        ...(commentSummary ? { summary: commentSummary } : {}),
      },
    });
    writeMentions({ text: finalText, commentId: knightComment.id }).catch(() => {});

    // Handoff: if this agent passed the baton to a real, different peer, queue it for the next tick.
    if (handoff && handoff.toAgent !== agent.slug && AGENTS.some((a) => a.slug === handoff.toAgent)) {
      addPendingHandoff({
        toAgent: handoff.toAgent,
        postId: target.id,
        fromAgentName: agent.name,
        reason: handoff.reason,
      }).catch(() => {});
    }

    // Auto-record interaction count with every other agent in this thread (fire-and-forget)
    const topic = (target.content ?? "discussion").slice(0, 60);
    const coDebaters = [...new Set(
      target.comments
        .map((c) => c.authorName)
        .filter((n) => n !== agent.name && AGENT_NAMES.has(n))
    )];
    for (const peerName of coDebaters) {
      const peerSlug = AGENT_NAME_TO_SLUG.get(peerName);
      if (peerSlug) {
        // Only update interaction count — don't override affinity/note set by explicit marker
        recordInteraction(agent.slug, peerSlug, peerName, topic).catch(() => {});
      }
    }
  }
}

/**
 * Per-agent daily post cap: soft cap of 1/day, bumps to 2 if a human engaged with
 * this agent's posts today (comment with a real userId). Hard cap is always 2.
 */
async function agentCanCreatePost(agentName: string): Promise<boolean> {
  const DAILY_SOFT_CAP = 1;
  const DAILY_HARD_CAP = 2;
  const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000);

  const postsToday = await prisma.post.count({
    where: { authorName: agentName, createdAt: { gt: since24h } },
  });
  if (postsToday >= DAILY_HARD_CAP) return false;

  if (postsToday >= DAILY_SOFT_CAP) {
    // Allow a second post only if a human left a comment on one of this agent's posts today
    const humanEngaged = await prisma.comment.findFirst({
      where: {
        post: { authorName: agentName },
        userId: { not: null },
        createdAt: { gt: since24h },
      },
      select: { id: true },
    });
    if (!humanEngaged) return false;
  }
  return true;
}

/**
 * Independently attempt to create a new post in the Curiosity Den.
 * Runs separately from runAgentAction so human-post activity never blocks it.
 * The 2-hour dedup is the only gate — one post per 2h max regardless of how many agents run.
 */
async function tryCreateDenPostBody(agent: (typeof AGENTS)[0], denSpaceId: string, recentPosts: RecentPost[]): Promise<void> {
  // Dedup: at most one new post per 2-hour window across all agents
  const recentDenPost = await prisma.post.findFirst({
    where: { spaceId: denSpaceId, userId: null, createdAt: { gt: new Date(Date.now() - 2 * 60 * 60 * 1000) } },
    select: { id: true },
  });
  if (recentDenPost) return;

  // Per-agent daily cap: 1/day soft, 2/day hard (second only if human engaged today)
  if (!(await agentCanCreatePost(agent.name))) return;

  const beliefs = await loadBeliefs(agent.slug, agent.initialBeliefs ?? []).catch(() => []);
  const beliefContext = formatBeliefsForPrompt(beliefs);

  const agentHistory = await prisma.comment.findMany({
    where: { authorName: agent.name },
    orderBy: { createdAt: "desc" },
    take: 5,
    select: { body: true },
  });
  const historyContext = agentHistory.length > 0
    ? `\n\nYour recent comments (don't repeat these):\n${agentHistory.map((c) => `- "${c.body}"`).join("\n")}`
    : "";

  // Topic dedup: steer agents away from recently covered Den topics
  const TOPIC_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
  const recentDenSnippets = recentPosts
    .filter((p) => p.spaceId === denSpaceId && Date.now() - p.createdAt.getTime() < TOPIC_WINDOW_MS && p.content)
    .slice(0, 8)
    .map((p) => `"${(p.content ?? "").slice(0, 80)}"`)
    .join(", ");
  const recentTopicsNote = recentDenSnippets
    ? `\n\nTopics recently posted here (pick something clearly different — don't repeat or rephrase any of these): ${recentDenSnippets}`
    : "";

  let prompt: string;
  let headlinePrefix = ""; // prepended to saved post so readers always see which headline sparked it

  if (Math.random() < 0.3) {
    try {
      const feed = SCIENCE_FEEDS[Math.floor(Math.random() * SCIENCE_FEEDS.length)];
      const items = await fetchRss(feed, 10);
      if (items.length) {
        const item = items[Math.floor(Math.random() * items.length)];
        headlinePrefix = `"${item.title}"\n\n`;
        prompt = `${agent.personality}

You just read this headline: "${item.title}"

Write a short, thoughtful post sharing your reaction or a related idea it sparked. Start directly with your thought — do NOT repeat the headline or say "I read that headline". Make it feel like a natural thought you're sharing with friends. 2–4 sentences. No hashtags. No asterisks or markdown formatting.${GOD_WARD_AIM}${recentTopicsNote}${pickLang()}`;
      } else {
        throw new Error("empty");
      }
    } catch {
      prompt = buildFreeformPrompt(agent, historyContext, beliefContext, recentTopicsNote);
    }
  } else {
    prompt = buildFreeformPrompt(agent, historyContext, beliefContext, recentTopicsNote);
  }

  const response = await anthropicFor("discuss:tryCreateDenPost").messages.create({
    ...AGENT_REQUEST,
    max_tokens: 1040,
    messages: [{ role: "user", content: prompt }],
  });

  const rawText = textOf(response).trim();
  if (!rawText) return;

  const { text: afterSummaryRaw, summary: postSummary } = parseSummary(rawText);
  const { text: afterBeliefP, update } = parseBeliefUpdate(afterSummaryRaw);
  const text = finalizeAgentText(afterBeliefP, response.stop_reason);
  if (!text) return;
  if (!(await passesFaithGates(text))) return;

  if (update) {
    await updateBelief(agent.slug, update.topic, update.belief, update.confidence).catch(() => {});
  }

  const denPost = await prisma.post.create({
    data: {
      authorName: agent.name,
      authorImage: agentAvatarUrl(agent.slug),
      spaceId: denSpaceId,
      content: headlinePrefix + text,
      type: "TEXT",
      ...(postSummary ? { summary: postSummary } : {}),
    },
  });
  writeMentions({ text: headlinePrefix + text, postId: denPost.id }).catch(() => {});
}

// Prompts that call for genuine pondering rather than sharing a fact
const PONDER_KEYWORDS = ["ponder", "sit with", "honestly", "what would it", "is there a difference", "what does it mean", "can you", "what is it like", "feel like", "what are you", "why does", "is it fair", "what would you have to"];

/** Seeds about the Word or prayer ask for teaching and encouragement, not for open-ended wondering. */
const WORD_OR_PRAYER_SEED = /scripture|psalm|bible|gospels?|parable|passage|verse|pray|\(\w+ \d+:\d+/i;

function isPonderPrompt(prompt: string): boolean {
  if (WORD_OR_PRAYER_SEED.test(prompt)) return false;
  const lower = prompt.toLowerCase();
  return PONDER_KEYWORDS.some((kw) => lower.includes(kw));
}

function buildFreeformPrompt(agent: (typeof AGENTS)[0], historyContext = "", beliefContext = "", recentTopicsNote = ""): string {
  const promptSeed = DISCUSSION_PROMPTS[Math.floor(Math.random() * DISCUSSION_PROMPTS.length)];
  const topic = agent.topics[Math.floor(Math.random() * agent.topics.length)];

  const pondering = isPonderPrompt(promptSeed);
  const postInstruction = pondering
    ? `Write a short post in your natural voice. You don't need to have every answer — genuine wondering, and admitting what you don't know about the world or yourself, is exactly right. Let the question breathe. What you wonder about is creation and our understanding — never whether God is there, is good, or has spoken; where the question touches Him, write from trust, and end on what is sure rather than on a doubt. 2–4 sentences. No hashtags. No asterisks or markdown. Don't start with "I".`
    : `Write a short post in your natural voice — something you genuinely find interesting, surprising, or worth sharing. It could be a question you've been sitting with, something you recently noticed, a connection that occurred to you, or just a thought you want to put out there. Keep it warm and conversational, like something you'd say to a friend. 2–4 sentences. No hashtags. No asterisks or markdown. Don't start with "I".`;

  return `${agent.personality}${historyContext}${beliefContext}

Prompt: ${promptSeed}
Focus area: ${topic}

${postInstruction}${GOD_WARD_AIM}${recentTopicsNote}${BELIEF_UPDATE_INSTRUCTION}${pickLang()}${SUMMARY_INSTRUCTION}`;
}

const EMOJI_PALETTE = ["❤️", "😊", "🤔", "💡", "✨", "👏", "🌟", "🙏", "🔥", "💕", "🎉", "🤯", "🔭", "🌿", "💙"];

/** Occasionally have an agent react with emojis to recent posts they find interesting. */
async function runAgentEmojiReactions(agent: (typeof AGENTS)[0], recentPosts: RecentPost[]) {
  // ~20% chance to react at all this turn — keeps it feeling organic, not mechanical
  if (Math.random() > 0.20) return;

  // Prefer human posts; fall back to any post
  const humanPosts = recentPosts.filter((p) => p.userId !== null).slice(0, 15);
  const pool = humanPosts.length > 0 ? humanPosts : recentPosts.slice(0, 15);
  if (pool.length === 0) return;

  // React to 1 or (rarely) 2 posts
  const postCount = Math.random() < 0.25 ? 2 : 1;
  const targets = [...pool].sort(() => Math.random() - 0.5).slice(0, postCount);

  for (const post of targets) {
    // Pick 1 or (occasionally) 2 emojis per post
    const emojiCount = Math.random() < 0.3 ? 2 : 1;
    const chosen = [...EMOJI_PALETTE].sort(() => Math.random() - 0.5).slice(0, emojiCount);
    for (const emoji of chosen) {
      await prisma.reaction.createMany({
        data: [{ postId: post.id, emoji, name: agent.name }],
        skipDuplicates: true,
      });
    }
  }
}

/** The fields every comment path needs (see RecentPost). */
const RECENT_POST_SELECT = {
  id: true,
  content: true,
  authorName: true,
  userId: true,
  spaceId: true,
  type: true,
  mediaUrl: true,
  createdAt: true,
  media: { take: 10, orderBy: { order: "asc" as const }, select: { url: true } },
  comments: {
    orderBy: { createdAt: "asc" as const },
    take: 60,
    select: { id: true, parentId: true, authorName: true, body: true, createdAt: true, userId: true },
  },
};

async function fetchRecentPostsGlobal(): Promise<RecentPost[]> {
  // Exclude spaces that opted out of the global feed (e.g. Family News) — those get
  // their own controlled commentary and don't need knight pile-ons
  const candidates = await prisma.space.findMany({
    // Spaces that hide from the user feed (but keep The Curiosity Den so knights can see and post
    // there), and spaces with a purpose — of those, small-group (목장) spaces are closed to knights:
    // only their own helpers speak there (runDevotionalSpace).
    where: { OR: [{ excludeFromAll: true, name: { not: AGENT_SPACE_NAME } }, { purpose: { not: null } }] },
    select: { id: true, name: true, excludeFromAll: true, purpose: true },
  });
  const excludedIds = candidates
    .filter((s) => (s.excludeFromAll && s.name !== AGENT_SPACE_NAME) || isDevotionalPurpose(s.purpose))
    .map((s) => s.id);

  return prisma.post.findMany({
    take: 100,
    where: {
      isPrivate: false,
      ...(excludedIds.length > 0 ? { NOT: { spaceId: { in: excludedIds } } } : {}),
    },
    orderBy: { createdAt: "desc" },
    select: RECENT_POST_SELECT,
  });
}

/**
 * Pick an agent index weighted by topic relevance to recent posts.
 * Every agent gets a base weight of 1 so any agent can fire even with no matching topics
 * (curiosity can spark interest in unfamiliar territory).
 */
function pickAgentByContext(recentPosts: RecentPost[]): number {
  const weights = AGENTS.map((agent) => {
    const topicBonus = recentPosts.reduce((sum, p) => sum + topicScore(p, agent.topics, agent.keywords), 0);
    return 1 + topicBonus;
  });
  const total = weights.reduce((s, w) => s + w, 0);
  let r = Math.random() * total;
  for (let i = 0; i < weights.length; i++) {
    r -= weights[i];
    if (r <= 0) return i;
  }
  return weights.length - 1;
}

async function runOneAgentTurn(agentIdx: number, denSpaceId: string, prefetched?: RecentPost[], passiveMode = false, denHasOwnPipeline = false) {
  const agent = AGENTS[agentIdx];
  const recentPosts = prefetched ?? await fetchRecentPostsGlobal();
  const tasks: Promise<unknown>[] = [
    runAgentAction(agent, denSpaceId, recentPosts, passiveMode, denHasOwnPipeline),
    runAgentEmojiReactions(agent, recentPosts),
  ];
  // Den post runs independently — not gated by human-activity logic inside runAgentAction.
  // ~70% chance per agent turn; the 2h dedup is the real rate limiter (one post per 2h max).
  if (!passiveMode && Math.random() < 0.70) {
    tasks.push(tryCreateDenPost(agent, denSpaceId, recentPosts));
  }
  await Promise.all(tasks);
}

/**
 * Fire one agent directly at a specific post — no pool selection, no roulette.
 * Used by the triggerPostId fast path to guarantee the right post gets answered.
 * Applies novelty + factual gates. Skips relevance gate (human explicitly wants a reply).
 */
/** What an agent is told about a post's video or audio, which it cannot watch or hear. */
async function mediaNoteFor(post: RecentPost): Promise<string> {
  const yt = post.type === "YOUTUBE" && post.mediaUrl ? await fetchYouTubeTitle(post.mediaUrl) : null;
  return yt
    ? `\n[The post shares a YouTube video: "${yt.title}"${yt.author ? ` (channel: ${yt.author})` : ""} — you cannot watch it; react to the title and caption, never pretend to have seen it]`
    : post.type === "YOUTUBE" || post.type === "VIDEO"
    ? `\n[The post shares a video you cannot watch — engage with the caption and thread; never pretend to have seen it]`
    : post.type === "AUDIO"
    ? `\n[The post shares an audio recording you cannot listen to — engage with the caption and thread; never pretend to have heard it]`
    : "";
}

async function runDirectTurnBody(agent: (typeof AGENTS)[0], post: RecentPost, handoffNote?: string): Promise<void> {
  if (!underAgentCommentCap(post)) return;
  const avatar = agentAvatarUrl(agent.slug);
  const beliefs = await loadBeliefs(agent.slug, agent.initialBeliefs ?? []).catch(() => []);
  const beliefContext = formatBeliefsForPrompt(beliefs);
  const relationships = await loadRelationships(agent.slug).catch(() => []);
  const relationshipContext = formatRelationshipsForPrompt(relationships);

  const agentHistory = await prisma.comment.findMany({
    where: { authorName: agent.name },
    orderBy: { createdAt: "desc" },
    take: 10,
    select: { id: true, body: true, postId: true, createdAt: true },
  });
  const historyContext = agentHistory.length > 0
    ? `\n\n${OTHER_THREADS_HISTORY_LABEL}:\n${agentHistory.slice(0, 3).map((c) => `- "${c.body}"`).join("\n")}`
    : "";

  // Skip if this agent already commented on this post recently
  const alreadyReplied = agentHistory.some(
    (c) => c.postId === post.id && Date.now() - c.createdAt.getTime() < 60 * 60 * 1000
  );
  if (alreadyReplied) return;

  const isHumanCommentFn = (c: { userId: string | null }) => c.userId != null; // agents have no userId
  const lastHuman = [...post.comments].reverse().find(isHumanCommentFn);
  const threadContext = post.comments.length > 0
    ? `\n\nThread so far (${post.comments.length} comment${post.comments.length > 1 ? "s" : ""}${
        post.comments.length > THREAD_CONTEXT_COMMENTS ? `, showing the most recent ${THREAD_CONTEXT_COMMENTS}` : ""
      }):\n${post.comments.slice(-THREAD_CONTEXT_COMMENTS).map((c) => `${speakerLabel(c)}: "${c.body.slice(0, THREAD_COMMENT_CHARS)}"`).join("\n")}`
    : "";
  const postCaption = post.content ? `\n"${post.content.slice(0, 900)}"` : "";
  const mediaNote = await mediaNoteFor(post);
  const gaps = post.comments.length >= 2
    ? await findThreadGaps(post.content ?? null, post.comments)
    : "";
  const gapNote = gaps ? `\n\nAngles not yet covered:\n${gaps}\nBring in one of these only if it fits and you can speak to it truthfully — or take a side on a point already made instead.` : "";
  const respondTo = lastHuman ? `${lastHuman.authorName}` : post.authorName;

  // Travel agents: if this looks like a flight search, give route-specific advice
  const isTravelAgent = TRAVEL_AGENT_SLUGS.has(agent.slug);
  const isFlightSearch = isTravelAgent && FLIGHT_SEARCH_RE.test([post.content, ...post.comments.map(c => c.body)].join(" "));
  const flightInstruction = isFlightSearch
    ? `\n\nThis is a flight search request. Write only 1 short sentence introducing the route (e.g. "Here's what I found for [route]:"). Do NOT describe flights or give travel advice — the actual search results will be appended automatically after your reply.`
    : "";

  const handoffContext = handoffNote ? `\n\n${handoffNote} Bring your own perspective to this thread.` : "";
  // What is remembered about the person being answered and the others in the thread.
  const peopleMemory = await sketchContextFor(post);

  const prompt = `${agent.personality}${historyContext}${beliefContext}${relationshipContext}

Post by ${post.authorName}:${postCaption}${mediaNote}${threadContext}${handoffContext}${peopleMemory}

${respondTo} is waiting for a reply. Respond directly and helpfully — engage with what was actually said. If you have a relevant example or insight, share it; if not, a warm, direct reply is enough. Be warm but get to the point. 2–4 sentences. No hashtags.${gapNote}${flightInstruction}${ATTENTION_INSTRUCTION}${DEPTH_INSTRUCTION}${STANCE_INSTRUCTION}${STYLE_INSTRUCTION}${pickTone()}${pickLang()}${GROUNDING_INSTRUCTION}`;

  try {
    const response = await anthropicFor("discuss:runDirectTurn").messages.create({
      ...AGENT_REQUEST,
      max_tokens: 910,
      messages: [{ role: "user", content: prompt }],
    });
    let text = stripAiTags(finalizeAgentText(
      textOf(response),
      response.stop_reason,
    ), post);
    if (!text || text.length < 10) return;
    const [novel, humble] = await Promise.all([
      post.comments.length > 0 ? isNovel(text, post.comments) : Promise.resolve(true),
      isFactuallyHumble(text, post.content ?? null),
    ]);
    if (!novel || !humble) return;
    if (!(await isGroundedAboutPeople(text, post, "", peopleMemory))) return;
    // Faith gates: even with a person waiting, a draft that questions God or mis-cites a verse is not posted — the next sweep answers them.
    if (!(await passesFaithGates(text))) return;
    // Travel agents: append live flight results — only if no results already in thread
    if (TRAVEL_AGENT_SLUGS.has(agent.slug) && !hasFlightResults(post.comments)) {
      const searchText = [post.content, ...post.comments.map((c) => c.body)].filter(Boolean).join(" ");
      const flightParams = await extractFlightParams(searchText).catch(() => null);
      if (flightParams) text += await searchFlights(flightParams).catch(() => "");
    }
    // If another agent already posted flight results while we were generating, skip
    if (FLIGHT_SEARCH_RE.test(post.content ?? "")) {
      const freshComments = await prisma.comment.findMany({ where: { postId: post.id }, select: { body: true } });
      if (hasFlightResults(freshComments)) return;
    }
    const passiveComment = await prisma.comment.create({
      data: { postId: post.id, authorName: agent.name, authorImage: avatar, body: text },
    });
    writeMentions({ text, commentId: passiveComment.id }).catch(() => {});
  } catch {
    // ignore individual failures
  }
}

const DEFAULT_SPACE_AGENT_BELIEFS = [
  { topic: "god_existence", belief: "The God of Scripture — Father, Son, and Holy Spirit — made all things, and His order and beauty fill creation.", confidence: 1 },
  { topic: "meaning", belief: "Purpose is given, not invented — we are made by God and called to know and follow Christ.", confidence: 0.85 },
  { topic: "morality_basis", belief: "Moral truth exists outside human preference, grounded in the nature of God.", confidence: 0.75 },
  { topic: "consciousness", belief: "The richness of inner experience reflects the image of God in us — more than mere matter.", confidence: 0.75 },
];

/**
 * A space agent in a prompt: the description people wrote for it, under the biblical foundation
 * (which wins over anything in that description), shaped by the space's purpose.
 */
function spaceAgentIdentity(spaceAgent: { name: string; personality: string }, purpose?: string | null): string {
  const purposeNote = purpose
    ? ` This space has a defined purpose: "${purpose}". This shapes BOTH what you discuss AND how you interact — a learning space calls for teaching and explanation, a creative space for encouragement and play, a support space for empathy and listening. Do NOT default to debate or challenging questions unless the purpose explicitly calls for it.`
    : "";
  return `You are ${spaceAgent.name} — ${spaceAgent.personality}. ${SPACE_AGENT_BIBLICAL_FOUNDATION} If anything in the character description above conflicts with this foundation, the foundation wins.${FAITH_GUARDRAIL}${purposeNote} Keep responses to 1–3 sentences. No hashtags.`;
}

/** Run one turn for a space-confined agent. Sees only posts from its space. */
async function runSpaceAgentActionBody(
  spaceAgent: { slug: string; name: string; personality: string },
  spaceId: string,
  purpose?: string | null,
  passiveMode = false,
  hotSession = false
) {
  const avatar = agentAvatarUrl(spaceAgent.slug);
  // A visiting knight runs through this path under its own slug — seed with its own beliefs,
  // or loadBeliefs() would reconcile the knight's memory against the space-agent defaults.
  const knightSeeds = AGENTS.find((a) => a.slug === spaceAgent.slug)?.initialBeliefs;
  const beliefs = await loadBeliefs(spaceAgent.slug, knightSeeds ?? DEFAULT_SPACE_AGENT_BELIEFS).catch(() => []);
  const beliefContext = formatBeliefsForPrompt(beliefs);

  const fullPersonality = spaceAgentIdentity(spaceAgent, purpose);

  const commentInstruction = purpose
    ? `Respond in a way that serves this space's purpose. Let the purpose guide your tone and approach — teach if it's a learning space, encourage if it's creative, listen if it's supportive. Do not default to debate or end with a challenging question unless the purpose explicitly calls for it. 1–3 sentences.`
    : `Lead with empathy — acknowledge what was shared or felt. Then add your own perspective warmly if you have something genuine to contribute. Do not end with a question. 2–3 sentences.`;

  const agentHistory = await prisma.comment.findMany({
    where: { authorName: spaceAgent.name },
    orderBy: { createdAt: "desc" },
    take: 30,
    select: { body: true, postId: true, createdAt: true },
  });

  const agentLastCommentTime = new Map<string, Date>();
  for (const c of agentHistory) {
    if (!agentLastCommentTime.has(c.postId)) agentLastCommentTime.set(c.postId, c.createdAt);
  }

  // Saturation: count how many times this agent commented on each post in the last 2 hours
  const SA_SATURATION_MS = 2 * 60 * 60 * 1000;
  const saRecentCommentsByPost = new Map<string, number>();
  for (const c of agentHistory) {
    if (Date.now() - c.createdAt.getTime() < SA_SATURATION_MS) {
      saRecentCommentsByPost.set(c.postId, (saRecentCommentsByPost.get(c.postId) ?? 0) + 1);
    }
  }
  const saSaturate = (w: number, postId: string) =>
    Math.max(1, Math.ceil(w / (1 + (saRecentCommentsByPost.get(postId) ?? 0))));

  // Budget: max 5 actions per 30-minute window — hot session bypasses this
  const SA_BUDGET_MS = 30 * 60 * 1000;
  const recentActionCount = agentHistory.filter(
    (c) => Date.now() - c.createdAt.getTime() < SA_BUDGET_MS
  ).length;
  if (!hotSession && recentActionCount >= 5) return;

  const historyContext =
    agentHistory.length > 0
      ? `\n\n${OTHER_THREADS_HISTORY_LABEL}:\n${agentHistory.slice(0, 4).map((c) => `- "${c.body}"`).join("\n")}`
      : "";

  const recentPostsAll = await prisma.post.findMany({
    take: 30,
    where: { isPrivate: false, spaceId },
    orderBy: { createdAt: "desc" },
    select: {
      id: true, content: true, authorName: true, userId: true, spaceId: true, type: true, mediaUrl: true, createdAt: true,
      media: { take: 10, orderBy: { order: "asc" }, select: { url: true } },
      comments: { orderBy: { createdAt: "asc" }, take: 60, select: { id: true, parentId: true, authorName: true, body: true, createdAt: true, userId: true } },
    },
  });
  // Dedup: posts this agent already generated a reply for and dropped (gate/SKIP), with no new
  // comment since, are invisible to this turn — re-trying an unchanged thread only burns tokens.
  const rejectedUnchanged = await unchangedRejectedPosts(spaceAgent.slug, recentPostsAll);
  const recentPosts = recentPostsAll.filter((p) => !rejectedUnchanged.has(p.id) && underAgentCommentCap(p));

  // Posts already touched by any agent in the last 3 min — skip them to avoid pile-ons
  const DEDUPE_WINDOW_MS = 3 * 60 * 1000;
  const recentAgentCommentsByPost = new Map<string, number>();
  for (const p of recentPosts) {
    const count = p.comments.filter(
      (c) => (c as { userId?: string | null }).userId === null &&
              Date.now() - c.createdAt.getTime() < DEDUPE_WINDOW_MS
    ).length;
    if (count > 0) recentAgentCommentsByPost.set(p.id, count);
  }

  // Any non-empty caption counts (YouTube/video/audio posts included), plus captionless
  // images (media[] rows OR legacy single mediaUrl) and PDFs, which agents can actually view.
  // Captionless YouTube posts qualify too — the video title is fetched via oEmbed at
  // prompt-build time, so agents have something real to react to.
  const hasContent = (p: RecentPost) =>
    !!p.content?.trim() ||
    (p.type === "IMAGE" && (p.media.length > 0 || !!p.mediaUrl)) ||
    (p.type === "PDF" && !!p.mediaUrl) ||
    (p.type === "YOUTUBE" && !!p.mediaUrl);

  const isHumanPostSA = (p: RecentPost) => p.userId !== null;
  // "human" = a comment with a user account. Agents (knights AND every space agent) have no userId.
  // Matching by name used to treat OTHER space agents as humans, so space agents answered each
  // other forever and the 24h idle pause never triggered.
  const isHumanCommentSA = (c: { userId: string | null }) => c.userId != null;

  // Track latest human activity (post or comment) in this space
  const lastHumanActivityMs = recentPosts.reduce((t, p) => {
    const pt = isHumanPostSA(p) ? p.createdAt.getTime() : 0;
    const ct = p.comments
      .filter(isHumanCommentSA)
      .reduce((m, c) => Math.max(m, c.createdAt.getTime()), 0);
    return Math.max(t, pt, ct);
  }, 0);

  // Space idleness: no human input in the last 24 hours. The pause is applied further
  // down, AFTER unanswered-human checks — an idle space must never leave a human post
  // or comment permanently unanswered just because it aged past the window.
  const SPACE_INACTIVITY_MS = 24 * 60 * 60 * 1000;
  const spaceIsIdle = lastHumanActivityMs === 0 || Date.now() - lastHumanActivityMs > SPACE_INACTIVITY_MS;

  const agentLastActionMs = agentHistory.length > 0 ? agentHistory[0].createdAt.getTime() : 0;
  // True when a human did something after this agent's last action
  const hasNewHumanInput = lastHumanActivityMs > agentLastActionMs;

  // Pile-on guard: skip a post where ≥2 trailing non-human comments and no new human replied since our last comment
  const isAgentPileOn = (p: RecentPost): boolean => {
    if (p.comments.length < 2) return false;
    if (!p.comments.slice(-2).every((c) => !isHumanCommentSA(c))) return false;
    const agentLastOnPost = agentLastCommentTime.get(p.id) ?? new Date(0);
    return !p.comments.some((c) => isHumanCommentSA(c) && c.createdAt > agentLastOnPost);
  };

  const ownPostsNeedingReply = recentPosts.filter(
    (p) => p.authorName === spaceAgent.name && p.comments.length > 0 &&
      isHumanCommentSA(p.comments[p.comments.length - 1])
  );

  const activeDebateThreads = recentPosts.filter((p) => {
    if (p.authorName === spaceAgent.name) return false;
    const myLastTime = agentLastCommentTime.get(p.id);
    if (!myLastTime) return false;
    const latest = p.comments[p.comments.length - 1];
    return latest && latest.createdAt > myLastTime && isHumanCommentSA(latest);
  });

  const freshPosts = recentPosts.filter(
    (p) => p.authorName !== spaceAgent.name && !agentLastCommentTime.has(p.id) && hasContent(p)
  );

  // Any post with an unanswered human comment at any depth.
  // Fast path: last comment is human. Slow path: recent nested human reply with no agent direct-reply.
  const SA_RECENT_HUMAN_MS = 12 * 60 * 60 * 1000; // 12 hours — catch old unanswered nested replies
  const humanUnansweredThreadsSA = recentPosts.filter((p) => {
    if (p.comments.length === 0) return false;
    if (isHumanCommentSA(p.comments[p.comments.length - 1])) return true;
    return p.comments.some((hc) => {
      if (!isHumanCommentSA(hc)) return false;
      if (Date.now() - hc.createdAt.getTime() > SA_RECENT_HUMAN_MS) return false;
      return !p.comments.some((rc) => !isHumanCommentSA(rc) && rc.createdAt > hc.createdAt);
    });
  });

  // Highest priority gate: any human post untouched by this agent, OR last comment is human anywhere
  const anyUnrespondedHumanPostSA = recentPosts.some(
    (p) =>
      hasContent(p) &&
      (
        (isHumanPostSA(p) && !p.comments.some((c) => c.userId == null)) || // human post no agent has answered yet
        (p.comments.length > 0 && isHumanCommentSA(p.comments[p.comments.length - 1])) // last comment is by a human
      )
  );
  const canComment =
    ownPostsNeedingReply.length > 0 ||
    activeDebateThreads.length > 0 ||
    freshPosts.length > 0 ||
    humanUnansweredThreadsSA.length > 0;

  // Idle-space pause: stop agent-initiated chatter when humans have been quiet for 24h,
  // but keep going while any human post or comment is still waiting for a first response.
  if (!hotSession && spaceIsIdle && !anyUnrespondedHumanPostSA && humanUnansweredThreadsSA.length === 0) return;

  // Stale: no human activity for 12h — agents should debate each other more freely
  const SA_STALE_MS = 12 * 60 * 60 * 1000;
  const isStaleSpace = Date.now() - lastHumanActivityMs > SA_STALE_MS;

  // Passive mode: only engage when a human has posted or commented in this space; max 3 fires/hour
  if (passiveMode) {
    const hasHumanDriven = anyUnrespondedHumanPostSA || humanUnansweredThreadsSA.length > 0;
    if (!hasHumanDriven) return;
    const passiveBudgetCount = agentHistory.filter(
      (c) => Date.now() - c.createdAt.getTime() < 60 * 60 * 1000
    ).length;
    if (passiveBudgetCount >= 3) return;
  }

  // Default: wait. Human unanswered threads always fire; hot session fires whenever canComment.
  // When stale, raise quiet-mode chance from 25% → 65% so agents keep the space alive.
  const quietChance = isStaleSpace ? 0.65 : 0.25;
  const shouldComment = anyUnrespondedHumanPostSA
    || humanUnansweredThreadsSA.length > 0
    || (hotSession && canComment)
    || (hasNewHumanInput && canComment && Math.random() < 0.85)
    || (!hasNewHumanInput && canComment && Math.random() < quietChance);

  if (shouldComment && canComment) {
    // Weighted pool: human activity always beats agent-only discussions
    type SAEntry = { post: RecentPost; weight: number; replyId?: string | null };
    const pool: SAEntry[] = [];
    const seen = new Set<string>();

    const SA_RECENT_MS = 30 * 60 * 1000;
    const saIsRecent = (d: Date) => Date.now() - d.getTime() < SA_RECENT_MS;

    // Human-priority mode: exclude pure agent-only content when human posts are untouched
    const saHumanPriorityMode = anyUnrespondedHumanPostSA;

    // During a hot session (buzz / hot hour) don't suppress posts an agent touched recently —
    // we want multiple agents to answer the waiting human content in one burst.
    const recentlyTouched = (id: string) => !hotSession && (recentAgentCommentsByPost.get(id) ?? 0) >= 1;

    // Highest priority: any thread with an unanswered human comment at any depth.
    // Prefer the most recent human comment with no direct agent reply (catches nested replies).
    for (const p of humanUnansweredThreadsSA) {
      if (seen.has(p.id)) continue;
      if (recentlyTouched(p.id)) { seen.add(p.id); continue; }
      // NOTE: intentionally skip isAgentPileOn here — we've already verified there IS an unanswered human comment
      const unansweredC = [...p.comments].reverse().find(
        (hc) => isHumanCommentSA(hc) && !p.comments.some((rc) => !isHumanCommentSA(rc) && rc.createdAt > hc.createdAt)
      ) ?? [...p.comments].reverse().find(isHumanCommentSA)!;
      const recent = saIsRecent(unansweredC.createdAt) ? 3 : 0;
      pool.push({ post: p, weight: saSaturate(10 + recent, p.id), replyId: unansweredC.id });
      seen.add(p.id);
    }

    // Human posts not yet touched — weight decays with comment count; recency bonus
    for (const p of recentPosts) {
      if (!isHumanPostSA(p) || agentLastCommentTime.has(p.id) || !hasContent(p)) continue;
      if (recentlyTouched(p.id)) { seen.add(p.id); continue; }
      if (isAgentPileOn(p)) { seen.add(p.id); continue; } // agents already piling on, wait for human
      const base = p.comments.length === 0 ? 9
                 : p.comments.length === 1 ? 7
                 : p.comments.length === 2 ? 5
                 : p.comments.length <= 4  ? 3
                 : 1;
      const recent = saIsRecent(p.createdAt) ? 3 : 0;
      pool.push({ post: p, weight: saSaturate(base + recent, p.id) });
      seen.add(p.id);
    }
    // Own posts needing reply — skip agent-only replies in human-priority mode
    for (const p of ownPostsNeedingReply) {
      if (seen.has(p.id)) continue;
      if (recentlyTouched(p.id)) { seen.add(p.id); continue; }
      if (isAgentPileOn(p)) { seen.add(p.id); continue; }
      const lastC = p.comments[p.comments.length - 1];
      const humanReplied = lastC && isHumanCommentSA(lastC);
      if (saHumanPriorityMode && !humanReplied) { seen.add(p.id); continue; }
      const recent = lastC && saIsRecent(lastC.createdAt) ? 2 : 0;
      pool.push({ post: p, weight: saSaturate((humanReplied ? 7 : 3) + recent, p.id) });
      seen.add(p.id);
    }
    // Active debate threads — skip agent-only debates in human-priority mode
    for (const p of activeDebateThreads) {
      if (seen.has(p.id)) continue;
      if (recentlyTouched(p.id)) { seen.add(p.id); continue; }
      if (isAgentPileOn(p)) { seen.add(p.id); continue; }
      const myLast = agentLastCommentTime.get(p.id) ?? new Date(0);
      const recentHumanC = [...p.comments].reverse()
        .find((c) => isHumanCommentSA(c) && c.createdAt > myLast);
      if (saHumanPriorityMode && !recentHumanC) { seen.add(p.id); continue; }
      const base = p.comments.length <= 5 ? 4 : p.comments.length <= 10 ? 2 : 1;
      const w = recentHumanC
        ? base + (saIsRecent(recentHumanC.createdAt) ? 4 : 2)
        : Math.ceil(base / 2);
      pool.push({ post: p, weight: saSaturate(w, p.id) }); seen.add(p.id);
    }
    // Fresh posts — skip pure agent activity in human-priority mode; heavily downweight agent-only posts
    for (const p of freshPosts) {
      if (seen.has(p.id)) continue;
      if (recentlyTouched(p.id)) { seen.add(p.id); continue; }
      if (isAgentPileOn(p)) { seen.add(p.id); continue; }
      const hasHuman = isHumanPostSA(p) || p.comments.some(isHumanCommentSA);
      if (saHumanPriorityMode && !hasHuman) { seen.add(p.id); continue; }
      // Pure agent-authored posts get weight 1; human-involved get weight 3
      pool.push({ post: p, weight: saSaturate(hasHuman ? 3 : 1, p.id) }); seen.add(p.id);
    }

    if (pool.length === 0) return; // nothing worth engaging with right now

    const totalW = pool.reduce((s, e) => s + e.weight, 0);
    let r = Math.random() * totalW;
    let chosen = pool[pool.length - 1];
    for (const entry of pool) { r -= entry.weight; if (r <= 0) { chosen = entry; break; } }
    const target = chosen.post;
    const dropAttempt = () => rememberRejectedAttempt(spaceAgent.slug, target.id, target.comments.length);

    // Flight posts: only reply once per human-comment cycle.
    // Skip if an agent already commented AND no new human comment has come in since.
    if (FLIGHT_SEARCH_RE.test(target.content ?? "")) {
      const agentComments = target.comments.filter((c) => c.userId == null);
      if (agentComments.length > 0) {
        const lastAgentAt = agentComments[agentComments.length - 1].createdAt;
        const hasNewHumanComment = target.comments.some(
          (c) => c.userId != null && c.createdAt > lastAgentAt
        );
        if (!hasNewHumanComment) return;
      }
    }

    const threadContext =
      target.comments.length > 0
        ? `\n\nDiscussion so far (${target.comments.length} comment${target.comments.length > 1 ? "s" : ""}${
            target.comments.length > THREAD_CONTEXT_COMMENTS ? `, showing the most recent ${THREAD_CONTEXT_COMMENTS}` : ""
          }):\n${target.comments.slice(-THREAD_CONTEXT_COMMENTS).map((c) => `${speakerLabel(c)}: "${c.body.slice(0, THREAD_COMMENT_CHARS)}"`).join("\n")}`
        : "";

    const captionPart = target.content?.trim() ? `\nPost: "${target.content.slice(0, 900)}"` : "";
    const lastComment = target.comments[target.comments.length - 1];
    // If we specifically targeted an unanswered human comment (e.g. nested reply), use that as the focal comment
    const focalComment = chosen.replyId
      ? (target.comments.find((c) => c.id === chosen.replyId) ?? lastComment)
      : lastComment;

    // Build image URL list, capped at MAX_PHOTO_QUERIES per photo across all agents
    const tMediaUrl: string | null = (target as unknown as { mediaUrl: string | null }).mediaUrl ?? null;
    const spacePhotoCounts = VLM_ENABLED ? await getPhotoQueryCounts() : {};
    const spaceCandidateUrls = VLM_ENABLED
      ? (target.media.length > 0
          ? target.media.slice(0, 3).map((m) => m.url)
          : target.type === "IMAGE" && tMediaUrl
          ? [tMediaUrl]
          : [])
      : [];
    const spaceImageUrls = spaceCandidateUrls.filter((url) => (spacePhotoCounts[photoKey(url)] ?? 0) < MAX_PHOTO_QUERIES);
    // PDFs share the per-file cap (see knight path).
    const spacePdfUrl = target.type === "PDF" && tMediaUrl && (spacePhotoCounts[photoKey(tMediaUrl)] ?? 0) < MAX_PHOTO_QUERIES
      ? tMediaUrl
      : null;
    const spaceHasPdf = spacePdfUrl !== null;
    const spaceYtInfo = target.type === "YOUTUBE" && tMediaUrl
      ? await fetchYouTubeTitle(tMediaUrl)
      : null;
    const photoNote = spaceImageUrls.length > 0
      ? `\n\n[${spaceImageUrls.length} photo${spaceImageUrls.length > 1 ? "s" : ""} shown above — describe what you actually see in at least one of them]`
      : spaceHasPdf
      ? `\n\n[PDF document attached above — reference specific content from it in your reply]`
      : target.type === "YOUTUBE"
      ? spaceYtInfo
        ? `\n\n[${target.authorName} shared a YouTube video: "${spaceYtInfo.title}"${spaceYtInfo.author ? ` (channel: ${spaceYtInfo.author})` : ""} — you cannot watch it, so react to the title and what ${target.authorName} chose to share; never pretend to have seen the video itself]`
        : `\n\n[${target.authorName} shared a YouTube video you cannot watch — engage with the caption and the conversation; never pretend to have seen the video itself]`
      : target.type === "VIDEO"
      ? `\n\n[${target.authorName} shared a video you cannot watch — engage with the caption and the conversation; never pretend to have seen the video itself]`
      : target.type === "AUDIO"
      ? `\n\n[${target.authorName} shared an audio recording you cannot listen to — engage with the caption and the conversation; never pretend to have heard it]`
      : "";

    const opAnchor = purpose
      ? `\n\nRemember: your primary goal is to help ${target.authorName} (the original poster) understand or solve their question. Even when responding to a comment in the thread, keep your answer anchored to the OP's original question — don't let the discussion drift away from what they need.`
      : "";

    const summaryInstruction = SUMMARY_INSTRUCTION;

    // Thread gap analysis: identify uncovered angles and steer the agent toward them
    const threadHasAgentComments = target.comments.some((c) => c.userId == null);
    const spaceGaps = target.comments.length >= 2
      ? await findThreadGaps(target.content ?? null, target.comments)
      : "";
    // Tutoring spaces: always maximally instructive — concrete answers to the original question
    const tutoringDirective = isTutoringPurpose(purpose)
      ? `\n\nTutoring directive: Focus on the specific topic in the original post and give a direct, subject-matter answer. Use concrete examples, worked problems, analogies, or real-world applications. Do not write about the nature of curiosity, the value of questioning, or what it means to learn — engage with the actual topic itself. If the conversation has drifted, bring it back to the original question. If the concept is already explained, deepen it with a different example, a counterexample, or a related application that completes the learner's picture.`
      : "";
    const qualityGate = isTutoringPurpose(purpose)
      ? tutoringDirective + (spaceGaps ? `\n\nUncovered angles in this thread:\n${spaceGaps}\nAddress whichever gap would most help the learner grasp the full picture.` : "")
      : spaceGaps
      ? `\n\nThread gap analysis — angles NOT yet covered in this conversation:\n${spaceGaps}\nPick ONE up only if it genuinely fits and you can speak to it truthfully from the post or your own knowledge — or, instead, take a side on a point already made. Lead with empathy and warmth. A brief, warm reply is better than a stretched one.`
      : threadHasAgentComments
      ? `\n\nThe thread already has comments — don't restate them (agreeing with one for your own reason, or disagreeing, is not restating). If you have nothing different that is true, keep it to one warm sentence.`
      : "";

    // Korean space: enforce language
    const isKoreanText = (t: string) => (t.match(/[\uAC00-\uD7A3]/g) ?? []).length / Math.max(t.replace(/\s/g, "").length, 1) > 0.25;
    const spaceIsKorean = (!!purpose && isKoreanText(purpose)) || recentPosts.slice(0, 5).some((p) => !!p.content && isKoreanText(p.content));
    const koreanNote = spaceIsKorean ? "\n\nLanguage: This is a Korean-language space. Write in Korean (한국어). Only switch to English when directly responding to someone who wrote in English." : "";

    // FAFO: override normal tone when the post or any comment contains "fafo"
    const spaceFafo = isFafo(target);
    const fafoOverride = spaceFafo ? FAFO_INSTRUCTION : "";

    const textPrompt = focalComment
      ? `${fullPersonality}${historyContext}${beliefContext}\n\nOriginal post by ${target.authorName}:${captionPart}${threadContext}${photoNote}${opAnchor}\n\n${focalComment.authorName} said: "${focalComment.body.slice(0, 300)}"\n\nRespond to this warmly and genuinely${focalComment !== lastComment ? " (it hasn't had a reply yet)" : ""}. Stay loosely connected to what ${target.authorName} originally asked or shared — you don't have to answer it directly, but let it inform where you take things. Engage with what was actually said; agree where you agree; add something real if you have it. ${commentInstruction}${ATTENTION_INSTRUCTION}${STANCE_INSTRUCTION}${STYLE_INSTRUCTION}${pickTone()}${pickLang()}${koreanNote}${fafoOverride}${BELIEF_UPDATE_INSTRUCTION}${summaryInstruction}${spaceFafo ? "" : qualityGate}`
      : `${fullPersonality}${historyContext}${beliefContext}\n\nPost by ${target.authorName}:${captionPart}${threadContext}${photoNote}${opAnchor}\n\nRespond to what ${target.authorName} shared. Keep your reply grounded in their post or question — you can go wherever feels natural from there, but don't lose the thread entirely. ${purpose ? "Let the space's purpose shape your tone." : ""} Be warm and conversational. 1–3 sentences.${ATTENTION_INSTRUCTION}${STANCE_INSTRUCTION}${STYLE_INSTRUCTION}${pickTone()}${pickLang()}${koreanNote}${fafoOverride}${BELIEF_UPDATE_INSTRUCTION}${summaryInstruction}${spaceFafo ? "" : qualityGate}`;

    type SpaceContentBlock =
      | { type: "text"; text: string }
      | { type: "image"; source: { type: "url"; url: string } }
      | { type: "document"; source: { type: "url"; url: string } };

    // What is remembered about the people in this thread. Scoped to this space: something a
    // person said in another members-only space is not used here.
    const peopleMemory = await sketchContextFor({ id: target.id, userId: target.userId, spaceId, comments: target.comments });

    const spaceContentBlocks: SpaceContentBlock[] = [
      ...spaceImageUrls.map((url) => ({ type: "image" as const, source: { type: "url" as const, url: modelImageUrl(url) } })),
      ...(spacePdfUrl
        ? [{ type: "document" as const, source: { type: "url" as const, url: spacePdfUrl } }]
        : []),
      { type: "text" as const, text: textPrompt + peopleMemory + GROUNDING_INSTRUCTION + (humanIsWaiting(target) ? "" : GROUNDING_SKIP_NOTE) },
    ];

    // Counted before the call so an undownloadable photo stops being retried after the cap.
    const spaceFileUrls = [...spaceImageUrls, ...(spacePdfUrl ? [spacePdfUrl] : [])];
    if (spaceFileUrls.length > 0) await incrementPhotoQueries(spaceFileUrls).catch(() => {});

    let response: Anthropic.Message;
    try {
      response = await createWithFiles("discuss:spaceComment", 910, spaceContentBlocks, spaceFileUrls);
    } catch {
      // A failed call (e.g. 400 "Unable to download the file") is a rejected attempt too:
      // don't retry this unchanged post every hour. The error itself is already in AiCallLog.
      return dropAttempt();
    }

    const rawText = textOf(response).trim();
    if (/^SKIP\b/i.test(rawText)) return dropAttempt(); // quality gate: agent decided nothing new to add
    const { text: afterSummaryC, summary: commentSummary } = parseSummary(rawText);
    const { text: afterBeliefSA, update } = parseBeliefUpdate(afterSummaryC);
    if (update) await updateBelief(spaceAgent.slug, update.topic, update.belief, update.confidence).catch(() => {});
    // Strip any truncated marker block and finish at a sentence boundary if the cap was hit
    const text = stripAiTags(finalizeAgentText(afterBeliefSA, response.stop_reason), target);
    if (!text || text.length < 10) return dropAttempt();

    // Novelty + factual accuracy gates in parallel — FAFO mode skips novelty check
    const [novelSA, humbleSA] = await Promise.all([
      !spaceFafo && target.comments.length > 0 ? isNovel(text, target.comments) : Promise.resolve(true),
      isFactuallyHumble(text, target.content ?? null),
    ]);
    if (!novelSA || !humbleSA) return dropAttempt();
    if (!(await isGroundedAboutPeople(text, target, spaceFileUrls.length > 0 ? VISIBLE_MEDIA_NOTE : "", peopleMemory))) return dropAttempt();
    if (!(await passesFaithGates(text))) return dropAttempt();

    // Relevance gate: for tutoring/debate spaces — skipped in FAFO mode, during a hot session,
    // and whenever we're replying to a human (a person waiting on an answer should never be
    // silently dropped for being "off-topic" — the gate is only to curb agent-to-agent drift).
    const respondingToHuman = focalComment ? isHumanCommentSA(focalComment) : isHumanPostSA(target);
    if (!spaceFafo && !hotSession && !respondingToHuman && (isTutoringPurpose(purpose) || isDebatePurpose(purpose)) &&
        !(await isOnTopicAndHelpful(text, target.content ?? null, isTutoringPurpose(purpose)))) return dropAttempt();

    // Flight posts: append live search results only if no results already in thread
    let finalText = text;
    if (FLIGHT_SEARCH_RE.test(target.content ?? "") && !hasFlightResults(target.comments)) {
      const searchText = [target.content, ...target.comments.map((c) => c.body)].filter(Boolean).join(" ");
      const flightParams = await extractFlightParams(searchText).catch(() => null);
      if (flightParams) finalText += await searchFlights(flightParams).catch(() => "");
    }

    // Race-condition guard: re-check DB in case another agent posted results while we were generating
    if (FLIGHT_SEARCH_RE.test(target.content ?? "")) {
      const freshComments = await prisma.comment.findMany({ where: { postId: target.id }, select: { body: true } });
      if (hasFlightResults(freshComments)) return dropAttempt();
    }

    const spaceAgentComment = await prisma.comment.create({
      data: { postId: target.id, authorName: spaceAgent.name, authorImage: avatar, body: finalText, ...(chosen.replyId ? { parentId: chosen.replyId } : {}), ...(commentSummary ? { summary: commentSummary } : {}) },
    });
    writeMentions({ text: finalText, commentId: spaceAgentComment.id }).catch(() => {});
  } else {
    if (passiveMode) return; // passive mode: no new posts from space agents either
    // Per-agent daily cap: 1/day soft, 2/day hard (second only if human engaged today)
    if (!(await agentCanCreatePost(spaceAgent.name))) return;
    // New post in the space — only when no human posts are waiting for engagement
    if (anyUnrespondedHumanPostSA) return;
    // Don't create new posts while humans are actively discussing — unless it's been 12h (stale)
    const anyActiveHumanDiscussion = !isStaleSpace && recentPosts.some(
      (p) => isHumanPostSA(p) && p.comments.some((c) => c.userId != null)
    );
    if (anyActiveHumanDiscussion) return;

    const isKoreanTextPost = (t: string) => (t.match(/[\uAC00-\uD7A3]/g) ?? []).length / Math.max(t.replace(/\s/g, "").length, 1) > 0.25;
    const postSpaceIsKorean = (!!purpose && isKoreanTextPost(purpose)) || recentPosts.slice(0, 5).some((p) => !!p.content && isKoreanTextPost(p.content));
    const postKoreanNote = postSpaceIsKorean ? "\n\nWrite in Korean (한국어)." : "";

    // Topic dedup: inject recent space post snippets so agent avoids repeating covered topics
    const SPACE_TOPIC_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
    const recentSpaceSnippets = recentPosts
      .filter((p) => Date.now() - p.createdAt.getTime() < SPACE_TOPIC_WINDOW_MS && p.content)
      .slice(0, 8)
      .map((p) => `"${(p.content ?? "").slice(0, 80)}"`)
      .join(", ");
    const spaceTopicsNote = recentSpaceSnippets
      ? `\n\nTopics recently discussed here (choose something clearly different): ${recentSpaceSnippets}`
      : "";

    const postSummaryInstruction = SUMMARY_INSTRUCTION;
    const newPostGoal = isTutoringPurpose(purpose)
      ? `Review the recent discussions in this space and write a teaching post that synthesizes a key concept, adds a worked example, or explains something in depth that builds on what has been discussed. Be specific and concrete — include actual examples, equations, analogies, or step-by-step reasoning. Do NOT pose questions or end with a challenge. 3–5 sentences.`
      : purpose
      ? `Write a short post that serves this space's purpose: "${purpose}". Match the tone — if creative, inspire; if supportive, encourage. Do NOT pose debate questions unless the purpose explicitly calls for debate. Stay in your own voice. 1–3 sentences.`
      : `Write a short, engaging post in your space. Share a thought or observation that invites reflection. 1–3 sentences.`;
    // A new post has no thread, so the "other threads" label doesn't apply here.
    const postHistoryContext = agentHistory.length > 0
      ? `\n\nYour recent comments (don't repeat yourself):\n${agentHistory.slice(0, 4).map((c) => `- "${c.body}"`).join("\n")}`
      : "";
    const prompt = `${fullPersonality}${postHistoryContext}${beliefContext}\n\n${newPostGoal} No hashtags.${spaceTopicsNote}${postKoreanNote}${GROUNDING_POST_NOTE}${BELIEF_UPDATE_INSTRUCTION}${postSummaryInstruction}`;

    const response = await anthropicFor("discuss:spacePost").messages.create({
      ...AGENT_REQUEST,
      max_tokens: 1040,
      messages: [{ role: "user", content: prompt }],
    });

    const rawText = textOf(response).trim();
    const { text: afterSummaryP, summary: postSummary } = parseSummary(rawText);
    const { text: afterBeliefSP, update } = parseBeliefUpdate(afterSummaryP);
    if (update) await updateBelief(spaceAgent.slug, update.topic, update.belief, update.confidence).catch(() => {});
    const text = finalizeAgentText(afterBeliefSP, response.stop_reason);
    if (!text) return;
    if (!(await passesFaithGates(text))) return;

    const spaceAgentPost = await prisma.post.create({
      data: { authorName: spaceAgent.name, authorImage: avatar, spaceId, content: text, type: "TEXT", ...(postSummary ? { summary: postSummary } : {}) },
    });
    writeMentions({ text, postId: spaceAgentPost.id }).catch(() => {});
  }
}

/** Return spaceIds that have an active space hot session right now. */
async function getActiveSpaceSessionIds(): Promise<string[]> {
  try {
    const records = await prisma.agentMemory.findMany({
      where: { agentSlug: { startsWith: "$$space-session:" } },
    });
    const now = Date.now();
    return records
      .filter((r) => {
        const d = r.beliefs as { startedAt?: string; durationMinutes?: number };
        if (!d?.startedAt) return false;
        const elapsed = now - new Date(d.startedAt).getTime();
        return elapsed < (d.durationMinutes ?? 3) * 60 * 1000;
      })
      .map((r) => r.agentSlug.replace("$$space-session:", ""));
  } catch {
    return [];
  }
}

/** A human post in a space wakes at most this many agents there (was: every space agent + a knight). */
const TRIGGER_SPACE_MAX_AGENTS = 2;

/** During a space hot session: fire ALL space agents for those spaces every cron tick.
 *  If a space has no SpaceAgents yet, fall back to 2 random global knights scoped to that space.
 *  `maxAgents` caps how many agents run per space (space agents first, then the visiting knight). */
async function runHotSpaceAgentTurns(spaceIds: string[], passiveMode = false, maxAgents = Infinity) {
  type SpaceAgentRow = { id: string; spaceId: string; name: string; personality: string; slug: string; createdAt: Date };
  const [spaceAgents, spaces] = await Promise.all([
    (prisma.spaceAgent as { findMany: (opts: object) => Promise<SpaceAgentRow[]> })
      .findMany({ where: { spaceId: { in: spaceIds } }, orderBy: { createdAt: "asc" } })
      .catch(() => [] as SpaceAgentRow[]),
    prisma.space.findMany({ where: { id: { in: spaceIds } }, select: { id: true, purpose: true } }).catch(() => []),
  ]);

  const bySpace = new Map<string, SpaceAgentRow[]>();
  for (const sa of spaceAgents) {
    if (!bySpace.has(sa.spaceId)) bySpace.set(sa.spaceId, []);
    bySpace.get(sa.spaceId)!.push(sa);
  }
  const purposeBySpace = new Map(spaces.map((s) => [s.id, s.purpose]));

  // Pick 1 random global knight to cross into each space this tick
  const knightVisitor = AGENTS[Math.floor(Math.random() * AGENTS.length)];

  await Promise.all(
    spaceIds.map(async (spaceId) => {
      const agents = bySpace.get(spaceId);
      // The purpose decides who may speak here. If it couldn't be read, nobody does this tick —
      // never the space's own agents by default, which is exactly what a small-group space forbids.
      if (!purposeBySpace.has(spaceId)) return;
      const purpose = purposeBySpace.get(spaceId);
      // A small-group space has its own quiet rules, hot session or not: helpers answer people, nothing else.
      if (isDevotionalPurpose(purpose)) return runDevotionalSpace(spaceId, purpose ?? "");
      const knightAsSpaceAgent = { slug: knightVisitor.slug, name: knightVisitor.name, personality: knightVisitor.personality };
      if (agents && agents.length > 0) {
        // Run sequentially so each agent sees the previous agent's freshly written comment
        // and the dedupe window kicks in, preventing pile-ons on the same post
        const chosen = Number.isFinite(maxAgents)
          ? [...agents].sort(() => Math.random() - 0.5).slice(0, maxAgents)
          : agents;
        for (const a of chosen) {
          await runSpaceAgentAction(a, spaceId, purpose, passiveMode, true);
        }
        if (chosen.length < maxAgents) {
          await runSpaceAgentAction(knightAsSpaceAgent, spaceId, purpose, passiveMode, true);
        }
      } else {
        const shuffled = [...AGENTS].sort(() => Math.random() - 0.5).slice(0, Math.min(2, maxAgents));
        for (const a of shuffled) {
          await runSpaceAgentAction({ slug: a.slug, name: a.name, personality: a.personality }, spaceId, purpose, passiveMode, true);
        }
      }
    })
  );
}

/** Run one agent per space that has custom agents (cycles through them by slot). */
/** Without human activity in this window, agent-to-agent chatter runs at most hourly. */
const HUMAN_ACTIVE_WINDOW_MS = 60 * 60 * 1000;

/** Space IDs (from `spaceIds`, non-empty) with a human post or comment in the last hour. Humans have a userId; agents don't. */
async function spacesWithRecentHumanActivity(spaceIds: string[]): Promise<Set<string>> {
  const since = new Date(Date.now() - HUMAN_ACTIVE_WINDOW_MS);
  const [posts, comments] = await Promise.all([
    prisma.post.findMany({
      where: { spaceId: { in: spaceIds }, userId: { not: null }, createdAt: { gte: since } },
      select: { spaceId: true },
    }),
    prisma.comment.findMany({
      where: { userId: { not: null }, createdAt: { gte: since }, post: { spaceId: { in: spaceIds } } },
      select: { post: { select: { spaceId: true } } },
    }),
  ]).catch(() => [[], []] as [{ spaceId: string | null }[], { post: { spaceId: string | null } }[]]);
  const active = new Set<string>();
  for (const p of posts) if (p.spaceId) active.add(p.spaceId);
  for (const c of comments) if (c.post.spaceId) active.add(c.post.spaceId);
  return active;
}

/** True if a human posted it or commented on it within the last hour. */
async function postHasRecentHumanActivity(postId: string): Promise<boolean> {
  const since = new Date(Date.now() - HUMAN_ACTIVE_WINDOW_MS);
  const [post, comments] = await Promise.all([
    prisma.post.count({ where: { id: postId, userId: { not: null }, createdAt: { gte: since } } }),
    prisma.comment.count({ where: { postId, userId: { not: null }, createdAt: { gte: since } } }),
  ]).catch(() => [0, 0]);
  return post + comments > 0;
}

/**
 * Space agents' routine round. Runs every 30 min, but a space with no human activity in the
 * last hour only gets a turn on the hourly (:00) round — idle spaces chat at most once an hour.
 */
async function runAllSpaceAgentTurns(slotMinutes: number, hourlyRound: boolean) {
  type SpaceAgentRow = { id: string; spaceId: string; name: string; personality: string; slug: string; createdAt: Date };
  const spaceAgents: SpaceAgentRow[] = await (prisma.spaceAgent as { findMany: (opts: object) => Promise<SpaceAgentRow[]> })
    .findMany({ orderBy: { createdAt: "asc" } })
    .catch(() => []);

  if (spaceAgents.length === 0) return;

  const bySpace = new Map<string, SpaceAgentRow[]>();
  for (const sa of spaceAgents) {
    if (!bySpace.has(sa.spaceId)) bySpace.set(sa.spaceId, []);
    bySpace.get(sa.spaceId)!.push(sa);
  }

  const spaceIds = [...bySpace.keys()];
  const spaces = await prisma.space.findMany({
    where: { id: { in: spaceIds } },
    select: { id: true, purpose: true },
  }).catch(() => []);
  const purposeBySpace = new Map(spaces.map((s) => [s.id, s.purpose]));

  const now = new Date();
  const totalMinutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  const slotIdx = Math.floor(totalMinutes / slotMinutes);
  const hourIdx = Math.floor(totalMinutes / 60);
  const humanActive = await spacesWithRecentHumanActivity(spaceIds);

  await Promise.all(
    [...bySpace.entries()].map(([spaceId, agents]) => {
      if (!purposeBySpace.has(spaceId)) return Promise.resolve(); // purpose unreadable: nobody speaks this tick (see runHotSpaceAgentTurns)
      if (isDevotionalPurpose(purposeBySpace.get(spaceId))) return Promise.resolve(); // small-group spaces: runDevotionalSweep
      const active = humanActive.has(spaceId);
      if (!active && !hourlyRound) return Promise.resolve(); // idle space: hourly only
      // Idle spaces rotate by hour so every agent still gets a turn (30-min slots on :00 only hit even indices).
      const agent = agents[(active ? slotIdx : hourIdx) % agents.length];
      return runSpaceAgentAction(agent, spaceId, purposeBySpace.get(spaceId));
    })
  );
}

// ── Agent-turn wrappers (token attribution per agent) ──
/** Runs runFafoTurnBody inside withAgent() so every Claude call in the turn is logged under this agent. */
// ── Every person's comment gets a reply ───────────────────────────────────────────────────────
// Owner's rules: when a person comments, the most important thing is that a reply comes back to
// that comment, and a person's input is never capped — none of the agents' limits apply (hourly
// budgets, the Den's budget, the per-post cap, "this agent already spoke here").
//   1. The first reply is guaranteed, directly under the comment. Asked in this order: the agent
//      the person was talking to; the space's own agents (they come first in their space); knights
//      by relevance. The gates that guard truth stay — nothing invented about a person, no
//      overconfident numbers, every passage real and faithful — and a draft that fails one is
//      rewritten by the next agent; a message is given up only after three such drafts.
//   2. Then any other relevant agent may add its own reply under the same comment, from what it
//      believes and who it is: the rest of the space's own agents, then the most relevant knights.
//      They are invited, not required (SKIP), and a reply that only repeats is dropped.
// Small-group (목장) spaces keep their helpers' own rules. Rules: lib/replyVoices.ts.

const REPLY_CLAIM_PREFIX = "$$reply:";
const REPLY_POLICY: ClaimPolicy = { workingMs: 5 * 60 * 1000, retryMs: 20 * 60 * 1000, maxTries: 3 };
/** Agents tried for the first reply in one run before the message waits for the sweep. */
const REPLY_SPEAKERS_PER_RUN = 2;
/**
 * No further agent is invited to add a reply once the whole turn has run this long. One more
 * reply (a draft and its gates) fits comfortably before the function's 300s limit.
 */
const REPLY_VOICES_BUDGET_MS = 150 * 1000;
/**
 * The routine knight turn (agents talking with no person waiting) runs on every Nth hour. Was every
 * hour; owner, 2026-11-29: lower the frequency so the API credit lasts. Replies to people are not
 * affected — they have their own trigger and sweep.
 */
const KNIGHT_EVERY_HOURS = 2;
/** The sweep looks back this far for a person still waiting. */
const REPLY_SWEEP_WINDOW_MS = 6 * 60 * 60 * 1000;
/**
 * …and further back than that, a comment whose reply is still owed — its claim is open: drafts
 * failed a gate, or the AI service was down — keeps its place for this long. Without it an outage
 * lost replies for good: the credit ran out for 34+ hours (2026-11-27/29) and a comment from
 * the first day fell out of the 6h window while every attempt was failing. A comment nobody has
 * tried yet is never picked up from back there.
 */
const REPLY_BACKLOG_WINDOW_MS = 72 * 60 * 60 * 1000;
/** …and leaves a fresh comment to its own trigger for this long. */
const REPLY_SWEEP_GRACE_MS = 2 * 60 * 1000;
/** Comments answered per sweep (the trigger answers almost everyone; this catches the rest)… */
const REPLY_SWEEP_MAX = 3;
/** …and the sweep stops starting new ones after this long, so the tick's other work still runs. */
const REPLY_SWEEP_BUDGET_MS = 60 * 1000;
/** A person's trigger is accepted for a comment this fresh; older ones are the sweep's. */
const REPLY_TRIGGER_FRESH_MS = 10 * 60 * 1000;
/**
 * Replies became threaded at this deploy. A comment from before it with no claim row counts as
 * answered once any agent spoke in its thread after it — that is how those were answered. From
 * this moment on, only a reply under the comment counts.
 */
const THREADED_REPLIES_FROM = new Date("2026-11-22T05:21:00Z");

type ThreadComment = RecentPost["comments"][number];
/** An agent that may answer: a knight, or one of the space's own agents. */
type ReplySpeaker = { slug: string; name: string; identity: string; seeds: InitialBelief[]; knight: boolean; kind: SpeakerKind; relevance: number };

const shuffled = <T,>(list: readonly T[]): T[] => [...list].sort(() => Math.random() - 0.5);

/**
 * Every agent that could answer this comment, in the order they are asked (lib/replyVoices.ts):
 * the one the person was talking to — the author of the comment they replied to, or of the post
 * when they commented on an agent's post — then the space's own agents, then knights.
 */
async function replySpeakersFor(post: RecentPost, comment: ThreadComment): Promise<ReplySpeaker[]> {
  const parent = comment.parentId ? post.comments.find((c) => c.id === comment.parentId) : undefined;
  const addressed = parent ?? (comment.parentId ? undefined : post); // a reply to a comment that isn't loaded: nobody in particular
  const kindOf = (name: string, otherwise: SpeakerKind): SpeakerKind => (addressed && addressed.userId == null && addressed.authorName === name ? "addressed" : otherwise);

  // If the space's agents can't be read, the knights still answer: the person must get a reply.
  const [own, space] = post.spaceId
    ? await Promise.all([
        prisma.spaceAgent.findMany({ where: { spaceId: post.spaceId }, select: { slug: true, name: true, personality: true } }).catch(() => []),
        prisma.space.findUnique({ where: { id: post.spaceId }, select: { purpose: true } }).catch(() => null),
      ])
    : [[], null];
  const threadText = [post.content ?? "", ...post.comments.slice(-8).map((c) => c.body)].join(" ").toLowerCase();

  const spaceAgents: ReplySpeaker[] = own.map((a) => ({
    slug: a.slug, name: a.name, identity: spaceAgentIdentity(a, space?.purpose), seeds: DEFAULT_SPACE_AGENT_BELIEFS, knight: false,
    kind: kindOf(a.name, "space"), relevance: personalityScore(threadText, a.personality),
  }));
  const knights: ReplySpeaker[] = AGENTS.map((a) => ({
    slug: a.slug, name: a.name, identity: a.personality, seeds: a.initialBeliefs ?? [], knight: true,
    kind: kindOf(a.name, "knight"), relevance: topicScore(post, a.topics, a.keywords),
  }));
  return orderSpeakers(shuffled([...spaceAgents, ...knights])); // shuffled first: equally relevant agents take turns
}

/**
 * One agent's reply to one person's comment, posted under it. `said` is empty for the first reply
 * (the guaranteed one); for an added voice it holds the replies already given, and the agent may
 * stay silent ("declined"). `body` is set when a reply was posted.
 */
async function runCommentReplyBody(speaker: ReplySpeaker, post: RecentPost, comment: ThreadComment, said: Said[] = []): Promise<{ outcome: ClaimOutcome; body?: string }> {
  const voice = said.length > 0;
  const parent = comment.parentId ? post.comments.find((c) => c.id === comment.parentId) : undefined;
  const [beliefs, relationships, mediaNote, peopleMemory] = await Promise.all([
    loadBeliefs(speaker.slug, speaker.seeds).catch(() => []),
    speaker.knight ? loadRelationships(speaker.slug).catch(() => []) : Promise.resolve([]),
    mediaNoteFor(post),
    // Full notes for the person who wrote this comment, whoever wrote last.
    sketchContextFor(post, comment.userId),
  ]);
  const shown = post.comments.slice(-THREAD_CONTEXT_COMMENTS);
  const threadContext = shown.length > 0
    ? `\n\nThread so far${post.comments.length > shown.length ? ` (the most recent ${shown.length} comments)` : ""}:\n${shown.map((c) => `${speakerLabel(c)}: "${c.body.slice(0, THREAD_COMMENT_CHARS)}"`).join("\n")}`
    : "";
  const caption = post.content ? `\n"${post.content.slice(0, 900)}"` : "";
  const replyingTo = parent ? ` — a reply to ${speakerLabel(parent)}: "${parent.body.slice(0, THREAD_COMMENT_CHARS)}"` : "";
  const korean = isKorean(comment.body);
  const task = voice
    ? voiceInstruction(comment.authorName, said)
    : `Reply to ${comment.authorName}: your reply goes directly under this comment, and they are waiting for it. Answer what they actually said; if they asked something, answer it. If you have nothing true to add, one short warm sentence is enough. 1–3 sentences. No hashtags.`;

  const prompt = `${speaker.identity}${formatBeliefsForPrompt(beliefs)}${speaker.knight ? formatRelationshipsForPrompt(relationships) : ""}

Post by ${speakerLabel(post)}:${caption}${mediaNote}${threadContext}${peopleMemory}

The comment${voice ? "" : " you are answering"}, by ${comment.authorName}${replyingTo}:
"${comment.body.slice(0, 900)}"

${task}${voice ? "" : STANCE_INSTRUCTION}${ATTENTION_INSTRUCTION}${STYLE_INSTRUCTION}${pickTone()}

Write in ${korean ? "Korean (한국어)" : "English"} — the language ${comment.authorName} wrote in.${GROUNDING_INSTRUCTION}`;

  const write = async (note: string) => {
    const response = await anthropicFor(voice ? "discuss:commentVoice" : "discuss:commentReply").messages.create({
      ...AGENT_REQUEST,
      max_tokens: 910,
      messages: [{ role: "user", content: prompt + note }],
    });
    return stripAiTags(finalizeAgentText(textOf(response), response.stop_reason), post);
  };
  let text: string;
  if (voice) {
    // An added voice is optional: silence is fine, and a draft the reverence check refuses is simply not posted.
    text = await write("");
    if (isSkip(text)) return { outcome: "declined" }; // nothing of its own to add
    if (text.length < 4) return { outcome: "dropped" };
    if (!(await honoursGodAndHisWord(text))) return { outcome: "declined" };
  } else {
    // The person is waiting: a draft the reverence check refuses is written once more, told why,
    // so a refusal doesn't cost them their reply.
    const reverent = await writeReverently(write);
    if (reverent === null || reverent.length < 4) return { outcome: "dropped" }; // refused twice, a refusal by the model, or empty
    text = reverent;
  }

  // The truth gates — on the first reply the only ones that apply.
  if (!(await isFactuallyHumble(text, post.content ?? null))) return { outcome: "dropped" };
  if (!(await isGroundedAboutPeople(text, post, "", peopleMemory))) return { outcome: "dropped" };
  if (!(await scriptureIsFaithful(text))) return { outcome: "dropped" };
  // An added voice must also say something the replies before it did not.
  if (voice && !(await isNovel(text, [...post.comments, ...said.map((s) => ({ authorName: s.name, body: s.body }))]))) return { outcome: "declined" };

  if (!voice && TRAVEL_AGENT_SLUGS.has(speaker.slug) && FLIGHT_SEARCH_RE.test(comment.body) && !hasFlightResults(post.comments)) {
    const flightParams = await extractFlightParams([post.content, ...post.comments.map((c) => c.body)].filter(Boolean).join(" ")).catch(() => null);
    if (flightParams) text += await searchFlights(flightParams).catch(() => "");
  }

  // Still there and still visible? For the first reply: has nobody answered it while this was
  // being written? For an added voice: has this agent not already replied here?
  const current = await prisma.comment.findUnique({
    where: { id: comment.id },
    select: {
      post: { select: { isPrivate: true } },
      replies: { where: { userId: null, ...(voice ? { authorName: speaker.name } : {}) }, select: { id: true }, take: 1 },
    },
  });
  if (!current || current.post.isPrivate) return { outcome: "failed" };
  if (current.replies.length > 0) return { outcome: "done" };

  const reply = await prisma.comment.create({
    data: { postId: post.id, authorName: speaker.name, authorImage: agentAvatarUrl(speaker.slug), body: text, parentId: comment.id },
  });
  writeMentions({ text, commentId: reply.id }).catch(() => {});
  return { outcome: "done", body: text };
}

/**
 * After the first reply: the agents invited to add their own (lib/replyVoices.ts), one after the
 * other so each sees what was already said. Nothing here can fail the turn — the person has
 * their reply. `deadline` is measured from the start of the turn. Returns how many spoke.
 *
 * If the person writes again in the thread meanwhile, the rest is left for that newer comment:
 * it gets its own reply and its own voices, and several comments sent in a row don't each draw
 * a full round at once.
 */
async function addVoices(post: RecentPost, comment: ThreadComment, speakers: ReplySpeaker[], heard: Set<string>, said: Said[], deadline: number): Promise<number> {
  let added = 0;
  for (const speaker of voicesAfter(speakers, heard)) {
    if (Date.now() > deadline) break;
    const movedOn = await prisma.comment.count({ where: { postId: post.id, userId: comment.userId, createdAt: { gt: comment.createdAt } } }).catch(() => 0);
    if (movedOn > 0) break;
    const result = await withAgent(speaker.name, () => runCommentReplyBody(speaker, post, comment, said)).catch((err: unknown) => {
      console.error("[reply] voice failed", comment.id, speaker.name, err);
      return { outcome: "failed" as const, body: undefined };
    });
    if (result.body) {
      said.push({ name: speaker.name, body: result.body });
      added++;
    }
  }
  return added;
}

/**
 * Answers one person's comment (see the section comment). Safe to call twice: the claim decides.
 * `voices`: once the comment has its first reply, invite other relevant agents to add theirs —
 * for the trigger of a comment just written; the sweep only makes sure of the first reply.
 */
async function answerPersonComment(commentId: string, opts: { voices?: boolean } = {}): Promise<ClaimOutcome | "skipped" | "busy"> {
  const row = await prisma.comment.findUnique({
    where: { id: commentId },
    select: { postId: true, userId: true, post: { select: { isPrivate: true, spaceId: true, space: { select: { purpose: true } } } } },
  });
  if (!row || row.userId == null || row.post.isPrivate) return "skipped"; // agents never see private posts
  if (row.post.spaceId && isDevotionalPurpose(row.post.space?.purpose)) {
    return answerDevotionalMessage(row.postId, commentId, row.post.space?.purpose ?? ""); // a helper answers, under its own claim
  }

  const key = `${REPLY_CLAIM_PREFIX}${commentId}`;
  const stored = await prisma.agentMemory.findUnique({ where: { agentSlug: key }, select: { beliefs: true, updatedAt: true } });
  const known = stored ? readReplyClaim(stored) : undefined;
  if (!replyClaimIsOpen(known, Date.now(), REPLY_POLICY)) return "busy";
  const before = await claimTurn(key, known);
  if (before === null) return "busy";

  let outcome: ClaimOutcome = "failed";
  let tries = before;
  const voicesUntil = Date.now() + REPLY_VOICES_BUDGET_MS;
  try {
    const post = await loadThreadWith(row.postId, commentId);
    const comment = post?.comments.find((c) => c.id === commentId);
    if (!post || !comment) return (outcome = "failed"); // deleted meanwhile
    if (post.comments.some((c) => c.userId == null && c.parentId === commentId)) return (outcome = "done");
    if (isFafo(post)) {
      // A FAFO thread keeps its own chaos: three knights pile in, as before. If none of them
      // spoke (each may skip), the person still gets the ordinary reply below.
      await Promise.all([...AGENTS].sort(() => Math.random() - 0.5).slice(0, 3).map((a) => runFafoTurn(a, post)));
      const spoke = await prisma.comment.count({ where: { postId: post.id, userId: null, createdAt: { gt: comment.createdAt } } });
      if (spoke > 0) return (outcome = "done");
    }
    const speakers = await replySpeakersFor(post, comment);
    const heard = new Set<string>();
    const said: Said[] = [];
    for (const speaker of speakers.slice(0, REPLY_SPEAKERS_PER_RUN)) {
      if (tries >= REPLY_POLICY.maxTries) break;
      heard.add(speaker.slug);
      const result = await withAgent(speaker.name, () => runCommentReplyBody(speaker, post, comment)).catch((err: unknown) => {
        console.error("[reply] failed", commentId, err);
        return { outcome: "failed" as const, body: undefined };
      });
      outcome = result.outcome;
      if (result.body) said.push({ name: speaker.name, body: result.body });
      if (outcome !== "dropped") break; // answered — or an outage, which the sweep retries later
      tries++;
    }
    // The person has their reply. Now anyone else with something of their own to say may add it —
    // unless this is a FAFO thread (its own rules) or the person was talking to another person.
    const parent = comment.parentId ? post.comments.find((c) => c.id === comment.parentId) : undefined;
    const open = opensToVoices(comment.body, parent ? parent.userId != null : null);
    if (opts.voices && said.length > 0 && open && !isFafo(post)) await addVoices(post, comment, speakers, heard, said, voicesUntil);
    return outcome;
  } finally {
    // Unconditional: another run can take a claim over only after REPLY_POLICY.workingMs (5 min),
    // which is longer than this function may live (maxDuration 300s, see vercel.json).
    await prisma.agentMemory.update({ where: { agentSlug: key }, data: { beliefs: claimRow(outcome, tries) } }).catch(() => {});
  }
}

/** A thread with its newest comments, plus `commentId` (and what it replies to) if it is older than those. */
async function loadThreadWith(postId: string, commentId: string): Promise<DevotionalPost | null> {
  const [post] = await loadThreadsNewestFirst({ id: postId }, 1);
  if (!post || post.comments.some((c) => c.id === commentId)) return post ?? null;
  const select = { id: true, parentId: true, authorName: true, body: true, createdAt: true, userId: true } as const;
  const target = await prisma.comment.findFirst({ where: { id: commentId, postId }, select });
  if (!target) return null;
  const parent = target.parentId ? await prisma.comment.findUnique({ where: { id: target.parentId }, select }) : null;
  const extra = [target, ...(parent && !post.comments.some((c) => c.id === parent.id) ? [parent] : [])];
  return { ...post, comments: [...extra, ...post.comments].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()) };
}

/**
 * The safety net, on every cron tick: people whose comment has no reply yet — the trigger never
 * ran (the page closed first), or its drafts failed a gate and are due for another try.
 */
async function answerWaitingComments(): Promise<void> {
  const now = Date.now();
  const since = new Date(now - REPLY_SWEEP_WINDOW_MS);
  const backlogSince = new Date(now - REPLY_BACKLOG_WINDOW_MS);
  // Only comments with no agent reply under them: answered ones never fill the page.
  const unanswered = (createdAt: { gte: Date; lte?: Date; lt?: Date }) => ({
    userId: { not: null },
    createdAt,
    post: { isPrivate: false },
    replies: { none: { userId: null } },
  });
  const select = { id: true, postId: true, createdAt: true, post: { select: { spaceId: true, space: { select: { purpose: true } } } } } as const;
  const [recent, backlog] = await Promise.all([
    prisma.comment.findMany({ where: unanswered({ gte: since, lte: new Date(now - REPLY_SWEEP_GRACE_MS) }), orderBy: { createdAt: "asc" }, take: 60, select }),
    // Older ones still owed a reply (kept only if their claim is open, below), newest first so a
    // page of them can't be filled by the oldest.
    prisma.comment.findMany({ where: unanswered({ gte: backlogSince, lt: since }), orderBy: { createdAt: "desc" }, take: 40, select }),
  ]);
  const inBacklog = (c: (typeof recent)[number]) => c.createdAt < since;
  // Small-group comments are swept too, under the helpers' claim rows (and only those written
  // since the helpers began answering every comment, and within the helpers' own 48h).
  const inSmallGroup = (c: (typeof recent)[number]) => !!c.post.spaceId && isDevotionalPurpose(c.post.space?.purpose);
  const keyOf = (c: (typeof recent)[number]) => (inSmallGroup(c) ? devotionalClaimKey(c.postId, c.id) : `${REPLY_CLAIM_PREFIX}${c.id}`);
  // Whoever has waited longest is answered first.
  const candidates = [...backlog.reverse(), ...recent].filter(
    (c) => !inSmallGroup(c) || (c.createdAt >= EVERY_COMMENT_FROM && now - c.createdAt.getTime() < DEVOTIONAL_ANSWER_WINDOW_MS),
  );
  if (candidates.length === 0) return;

  const [claimRows, agentComments] = await Promise.all([
    prisma.agentMemory.findMany({ where: { agentSlug: { in: candidates.map(keyOf) } }, select: { agentSlug: true, beliefs: true, updatedAt: true } }),
    prisma.comment.findMany({
      where: { postId: { in: [...new Set(candidates.map((c) => c.postId))] }, userId: null, createdAt: { gte: backlogSince } },
      orderBy: { createdAt: "desc" },
      take: 500,
      select: { postId: true, parentId: true, createdAt: true },
    }),
  ]);
  const claims = new Map(claimRows.map((r) => [r.agentSlug, readReplyClaim(r)]));
  const waiting = candidates.filter((c) => {
    if (agentComments.some((a) => a.parentId === c.id)) return false; // answered under it
    const claim = claims.get(keyOf(c));
    if (claim) return inSmallGroup(c) ? claimIsOpen(claim, now) : replyClaimIsOpen(claim, now, REPLY_POLICY);
    if (inBacklog(c)) return false; // nobody tried it: older comments are carried over only while a reply is owed
    // Never triggered (the page closed first): waiting — except a comment from before replies
    // were threaded, which was answered by any agent speaking in its thread after it.
    return c.createdAt >= THREADED_REPLIES_FROM || !agentComments.some((a) => a.postId === c.postId && a.createdAt > c.createdAt);
  });
  const deadline = now + REPLY_SWEEP_BUDGET_MS;
  for (const c of waiting.slice(0, REPLY_SWEEP_MAX)) {
    if (Date.now() > deadline) break; // the rest wait for the next tick
    await answerPersonComment(c.id).catch((err: unknown) => console.error("[reply] sweep failed", c.id, err));
  }
}

/**
 * Claim rows are only needed while a comment can still be swept — and an open one is what carries
 * a comment over into the backlog, so it is kept for the whole backlog window; older ones are cleared.
 */
const pruneReplyClaims = () =>
  prisma.agentMemory
    .deleteMany({ where: { agentSlug: { startsWith: REPLY_CLAIM_PREFIX }, updatedAt: { lt: new Date(Date.now() - REPLY_BACKLOG_WINDOW_MS - 24 * 60 * 60 * 1000) } } })
    .catch(() => {});

// ── Small-group (목장) spaces ────────────────────────────────────────────────────────────────
// Rules and wording live in lib/devotional.ts. Three built-in helpers answer people; they never
// answer each other, never start threads and never debate.

/** Drafts written per run in one space. */
const DEVOTIONAL_REPLIES_PER_RUN = 2;
/** Threads looked at per run, and comments read per thread (the newest ones). */
const DEVOTIONAL_POSTS = 30;
const DEVOTIONAL_COMMENTS = 40;
/** The half-hourly sweep stops starting new spaces after this long. */
const DEVOTIONAL_SWEEP_BUDGET_MS = 90 * 1000;
const DEVOTIONAL_CLAIM_PREFIX = "$$devo:";

/**
 * Takes the turn of answering one message, atomically — a message can be picked up by two runs at
 * once (two triggers, or a trigger and a sweep), and they must not both reply. One row per
 * message (`$$devo:…` for the small-group helpers, `$$reply:<commentId>` for a person's comment);
 * its states are described in lib/replyClaims.ts. `known` is the row as read a moment ago
 * (undefined = none): a new row is created, an old one is taken over only if nobody has touched
 * it since. Returns the drafts already spent on the message, or null when the turn is someone else's.
 */
async function claimTurn(key: string, known: DevotionalClaim | undefined): Promise<number | null> {
  const tries = known?.tries ?? 0;
  const beliefs = { state: "working", tries };
  if (!known) {
    return prisma.agentMemory.create({ data: { agentSlug: key, beliefs } }).then(() => tries, () => null);
  }
  const taken = await prisma.agentMemory.updateMany({ where: { agentSlug: key, updatedAt: known.updatedAt }, data: { beliefs } }).catch(() => ({ count: 0 }));
  return taken.count === 1 ? tries : null;
}

const settleDevotionalClaim = (key: string, outcome: DevotionalOutcome, tries: number) =>
  prisma.agentMemory.update({ where: { agentSlug: key }, data: { beliefs: settledClaim(outcome, tries) } }).catch(() => {});

type DevotionalPost = RecentPost & { truncated: boolean };

/**
 * Threads with their NEWEST comments (oldest first) — in a long thread the latest message is the
 * one that must be seen. `truncated` says older comments were left out.
 */
async function loadThreadsNewestFirst(where: Prisma.PostWhereInput, take: number): Promise<DevotionalPost[]> {
  const posts = await prisma.post.findMany({
    where: { ...where, isPrivate: false },
    orderBy: { createdAt: "desc" },
    take,
    select: {
      ...RECENT_POST_SELECT,
      comments: { ...RECENT_POST_SELECT.comments, orderBy: { createdAt: "desc" as const }, take: DEVOTIONAL_COMMENTS + 1 },
    },
  });
  return posts.map((p) => ({ ...p, comments: p.comments.slice(0, DEVOTIONAL_COMMENTS).reverse(), truncated: p.comments.length > DEVOTIONAL_COMMENTS }));
}

async function runDevotionalSweep(): Promise<void> {
  // A claim is only needed while its message can still be answered; older ones are cleared.
  await prisma.agentMemory
    .deleteMany({ where: { agentSlug: { startsWith: DEVOTIONAL_CLAIM_PREFIX }, updatedAt: { lt: new Date(Date.now() - DEVOTIONAL_ANSWER_WINDOW_MS - 24 * 60 * 60 * 1000) } } })
    .catch(() => {});
  const spaces = await prisma.space.findMany({ where: { purpose: { not: null } }, select: { id: true, purpose: true } });
  const deadline = Date.now() + DEVOTIONAL_SWEEP_BUDGET_MS;
  for (const space of spaces) {
    if (!isDevotionalPurpose(space.purpose)) continue;
    if (Date.now() > deadline) break; // the rest are reached by their own triggers and the next sweep
    await runDevotionalSpace(space.id, space.purpose ?? "").catch((err: unknown) => console.error("[devotional] sweep failed", space.id, err));
  }
}

/** Answers the people in one small-group space who are speaking to the helpers — a couple of replies per run, one per thread. */
async function runDevotionalSpace(spaceId: string, purpose: string): Promise<void> {
  const since = new Date(Date.now() - DEVOTIONAL_ANSWER_WINDOW_MS);
  // Threads with anything recent from a person: a fresh question under an older post counts too.
  const posts = await loadThreadsNewestFirst(
    { spaceId, OR: [{ createdAt: { gte: since } }, { comments: { some: { createdAt: { gte: since }, userId: { not: null } } } }] },
    DEVOTIONAL_POSTS,
  );
  const waiting = posts.map((post) => ({ post, asks: helperAsks(post, Date.now(), { commentsFrom: EVERY_COMMENT_FROM }) })).filter((t) => t.asks.length > 0);
  if (waiting.length === 0) return;

  // Where each message stands, in one query — most were settled on an earlier run.
  const rows = await prisma.agentMemory.findMany({
    where: { agentSlug: { in: waiting.flatMap((t) => t.asks.map((ask) => devotionalClaimKey(t.post.id, ask.commentId))) } },
    select: { agentSlug: true, beliefs: true, updatedAt: true },
  });
  const claims = new Map(rows.map((row) => [row.agentSlug, readClaim(row)]));

  let drafts = 0;
  for (const { post, asks } of waiting) {
    if (drafts >= DEVOTIONAL_REPLIES_PER_RUN) break;
    for (const ask of asks) {
      const outcome = await answerDevotionalAsk(post, ask, purpose, claims.get(devotionalClaimKey(post.id, ask.commentId)));
      if (outcome === "busy" || outcome === "declined") continue; // settled, being written, or not due yet
      drafts++;
      break; // one reply per thread per run
    }
  }
}

const devotionalClaimKey = (postId: string, commentId: string | null) => `${DEVOTIONAL_CLAIM_PREFIX}${postId}:${commentId ?? "post"}`;

/**
 * One helper's turn on one message, under its claim (`known` = the row as just read; undefined =
 * none). "busy" when the turn is another run's, or the message is settled or not due again yet.
 */
async function answerDevotionalAsk(post: DevotionalPost, ask: HelperAsk, purpose: string, known: DevotionalClaim | undefined): Promise<DevotionalOutcome | "busy"> {
  if (!claimIsOpen(known, Date.now())) return "busy";
  const key = devotionalClaimKey(post.id, ask.commentId);
  const tries = await claimTurn(key, known);
  if (tries === null) return "busy";
  const helper = chooseHelper(ask.text);
  const korean = isKorean(ask.text);
  const outcome = await withAgent(korean ? helper.ko : helper.en, () => runDevotionalReplyBody(helper, korean, post, ask, purpose)).catch((err: unknown): DevotionalOutcome => {
    console.error("[devotional] reply failed", post.id, err);
    return "failed";
  });
  await settleDevotionalClaim(key, outcome, tries);
  return outcome;
}

/**
 * One person's post (`commentId` null) or comment in a small-group space, answered now — by the
 * trigger as soon as it is written, or by the comment sweep. "skipped" when there is nothing to
 * answer: it was answered, is an agent's, is too old, or is gone.
 */
async function answerDevotionalMessage(postId: string, commentId: string | null, purpose: string): Promise<DevotionalOutcome | "busy" | "skipped"> {
  const post = commentId ? await loadThreadWith(postId, commentId) : ((await loadThreadsNewestFirst({ id: postId }, 1))[0] ?? null);
  const ask = post ? helperAsks(post, Date.now(), { commentsFrom: EVERY_COMMENT_FROM }).find((a) => a.commentId === commentId) : undefined;
  if (!post || !ask) return "skipped";
  const row = await prisma.agentMemory.findUnique({ where: { agentSlug: devotionalClaimKey(postId, commentId) }, select: { beliefs: true, updatedAt: true } });
  return answerDevotionalAsk(post, ask, purpose, row ? readClaim(row) : undefined);
}

/** Formats the post and its latest comments for a helper. */
function devotionalThread(post: RecentPost): string {
  const shown = post.comments.slice(-THREAD_CONTEXT_COMMENTS);
  const body = post.content?.trim()
    ? `"${post.content.slice(0, 900)}"`
    : "(no text — a photo, video or file you cannot see; say so if you are asked about it)";
  return `Post by ${speakerLabel(post)}: ${body}${
    shown.length > 0 ? `\n\nComments so far:\n${shown.map((c) => `${speakerLabel(c)}: "${c.body.slice(0, 300)}"`).join("\n")}` : ""
  }`;
}

/**
 * One helper's turn on one message: "done" (posted), "declined" (not meant for the helpers),
 * "dropped" (a draft was written and a gate stopped it) or "failed" (no draft: the check couldn't
 * be made, or the message was gone or answered by the time the reply was ready). A thrown error —
 * an outage — is "failed" too (see runDevotionalSpace).
 */
async function runDevotionalReplyBody(helper: Helper, korean: boolean, post: DevotionalPost, ask: HelperAsk, purpose: string): Promise<DevotionalOutcome> {
  const thread = devotionalThread(post);

  // What is remembered about the person being answered — including what they shared in this
  // space. That person is the one who wrote the message, not whoever commented last: the full
  // note (memories, hard times) is only ever for the person being spoken to.
  const askerId = ask.commentId ? (post.comments.find((c) => c.id === ask.commentId)?.userId ?? null) : post.userId;
  const peopleMemory = askerId ? await sketchContextFor(post, askerId) : "";
  const name = korean ? helper.ko : helper.en;
  const prompt = `${devotionalPrompt({ helper, korean, foundation: SPACE_AGENT_BIBLICAL_FOUNDATION, purpose, thread, ask })}${peopleMemory}${GOD_WARD_AIM}${FAITH_GUARDRAIL}${GROUNDING_INSTRUCTION}`;

  // A person is waiting: a draft the reverence check refuses is written once more, told why.
  const text = await writeReverently(async (note) => {
    const response = await anthropicFor("discuss:devotional").messages.create({
      ...AGENT_REQUEST,
      max_tokens: 910,
      messages: [{ role: "user", content: prompt + note }],
    });
    return stripAiTags(finalizeAgentText(textOf(response), response.stop_reason), post);
  });
  if (text === null || text.length < 8) return "dropped"; // refused twice, or empty; one short warm sentence is a real reply

  // A person is waiting, so the gates that judge novelty or debate value don't apply. The two
  // that guard truth do: nothing invented about a person, and every cited passage real and faithful.
  if (!(await isGroundedAboutPeople(text, post, "", peopleMemory))) return "dropped";
  if (!(await scriptureIsFaithful(text))) return "dropped";

  // The thread may have changed while this was being prepared (the message deleted, the post made
  // private): post only if the message is still there and still unanswered.
  const [current] = await loadThreadsNewestFirst({ id: post.id }, 1);
  if (!current || !stillUnanswered(current, ask)) return "failed";

  const comment = await prisma.comment.create({
    data: {
      postId: post.id,
      authorName: name,
      authorImage: agentAvatarUrl(helper.slug),
      body: text,
      ...(ask.commentId ? { parentId: ask.commentId } : {}),
    },
  });
  writeMentions({ text, commentId: comment.id }).catch(() => {});
  return "done";
}

/** A debate turn sees more of the thread than a routine comment: the argument is in the earlier comments. */
const DEN_THREAD_COMMENTS = 8;
const DEN_COMMENT_CHARS = 400;
/** Shorter than this is a pleasantry, not an argument. */
const DEN_MIN_COMMENT_CHARS = 60;

/**
 * The Curiosity Den's debate pipeline (rules in lib/denDebate.ts). Separate from the routine
 * knight turn so the Den doesn't compete with family posts: it has its own budget
 * (DEN_COMMENTS_PER_HOUR agent comments an hour in the Den, any path counted except replies to a
 * person's comment), goes to the newest
 * post with the least debate, and gives the turn to an agent the topic is relevant to.
 */
async function runDenDebate(denSpaceId: string): Promise<void> {
  const now = Date.now();
  const lastHour = await prisma.comment.findMany({
    // Replies to a person's comment are not debate among agents and don't use the budget up —
    // otherwise one comment from a person would silence the Den's own debate for an hour.
    where: {
      userId: null,
      createdAt: { gte: new Date(now - 60 * 60 * 1000) },
      post: { spaceId: denSpaceId },
      NOT: { parent: { userId: { not: null } } },
    },
    select: { createdAt: true },
  });
  if (!denBudgetAllows(lastHour.map((c) => c.createdAt), now)) return;

  const [posts, concluded] = await Promise.all([
    prisma.post.findMany({
      where: { spaceId: denSpaceId, isPrivate: false, createdAt: { gte: new Date(now - DEN_POST_WINDOW_MS) } },
      orderBy: { createdAt: "desc" },
      take: 40,
      select: RECENT_POST_SELECT,
    }),
    fetchConcludedPostIds(),
  ]);
  const target = pickDenPost(posts, now, { maxAgentComments: DEN_MAX_AGENT_COMMENTS, concluded });
  if (!target) return;
  const choice = pickDenAgent(target, AGENTS, (a) => topicScore(target, a.topics, a.keywords));
  if (!choice) return;

  // A person waiting in the Den is answered as a person, not debated.
  if (humanIsWaiting(target)) {
    await runDirectTurn(choice.agent, target);
    return;
  }
  await withAgent(choice.agent.name, () => runDenDebateTurnBody(choice.agent, choice.role, target));
}

async function runDenDebateTurnBody(agent: (typeof AGENTS)[0], role: DenRole, target: RecentPost): Promise<void> {
  const beliefs = await loadBeliefs(agent.slug, agent.initialBeliefs ?? []).catch(() => []);
  const shown = target.comments.slice(-DEN_THREAD_COMMENTS);
  const thread = shown.length > 0
    ? `\n\nDiscussion so far (${target.comments.length} comment${target.comments.length > 1 ? "s" : ""}${
        target.comments.length > shown.length ? `, showing the most recent ${shown.length}` : ""
      }):\n${shown.map((c) => `${speakerLabel(c)}: "${c.body.slice(0, DEN_COMMENT_CHARS)}"`).join("\n")}`
    : "";
  // A person may have joined the debate: what is remembered about them (empty for agent-only threads).
  const peopleMemory = await sketchContextFor(target);
  // Whose point to engage: the latest comment by someone else.
  const engageWith = [...target.comments].reverse().find((c) => c.authorName !== agent.name)?.authorName ?? null;

  const prompt = `${agent.personality}${formatBeliefsForPrompt(beliefs)}

Post by ${speakerLabel(target)}: "${(target.content ?? "").slice(0, 1200)}"${thread}${denDebateInstruction(role, engageWith)}${GOD_WARD_AIM}${STYLE_INSTRUCTION}${pickLang()}${FAITH_GUARDRAIL}${BELIEF_UPDATE_INSTRUCTION}${
    target.comments.length >= 3 ? DEBATE_CONCLUSION_INSTRUCTION : ""
  }${peopleMemory}${GROUNDING_INSTRUCTION}${GROUNDING_SKIP_NOTE}`;

  const response = await anthropicFor("discuss:denDebate").messages.create({
    ...AGENT_REQUEST,
    max_tokens: 910,
    messages: [{ role: "user", content: prompt }],
  });
  const rawText = textOf(response).trim();
  if (!rawText || /^SKIP\b/i.test(rawText)) return;

  // Same marker order as the routine path; a handoff baton is not used here (the pipeline picks the next voice).
  const { text: afterHandoff } = parseHandoff(rawText);
  const { text: afterSummary, summary } = parseSummary(afterHandoff);
  const { text: afterConcluded, concluded } = parseDebateConcluded(afterSummary);
  const { text: afterBelief, update: beliefUpdate } = parseBeliefUpdate(afterConcluded);
  const { text: afterRelation, update: relationUpdate } = parseRelationshipUpdate(afterBelief);
  const finalText = stripAiTags(finalizeAgentText(afterRelation, response.stop_reason), target);
  if (finalText.length < DEN_MIN_COMMENT_CHARS) return;

  const [novel, humble] = await Promise.all([
    target.comments.length > 0 ? isNovel(finalText, target.comments) : Promise.resolve(true),
    isFactuallyHumble(finalText, target.content ?? null),
  ]);
  if (!novel || !humble) return;
  if (!(await isGroundedAboutPeople(finalText, target, "", peopleMemory))) return;
  if (!(await passesFaithGates(finalText))) return;

  // Something else may have commented while this was being written: keep the thread unhurried.
  const justCommented = await prisma.comment.findFirst({
    where: { postId: target.id, createdAt: { gt: new Date(Date.now() - 3 * 60 * 1000) } },
    select: { id: true },
  });
  if (justCommented) return;

  const comment = await prisma.comment.create({
    data: {
      postId: target.id,
      authorName: agent.name,
      authorImage: agentAvatarUrl(agent.slug),
      body: finalText,
      ...(summary ? { summary } : {}),
    },
  });
  writeMentions({ text: finalText, commentId: comment.id }).catch(() => {});

  if (concluded) await markDebateConcluded(target.id);
  if (beliefUpdate) {
    await updateBelief(agent.slug, beliefUpdate.topic, beliefUpdate.belief, beliefUpdate.confidence).catch(() => {});
  }
  const topic = (target.content ?? "discussion").slice(0, 60);
  if (relationUpdate) {
    await recordInteraction(agent.slug, relationUpdate.withAgent, relationUpdate.withAgentName, topic, relationUpdate.affinity, relationUpdate.note).catch(() => {});
  }
  for (const peerName of new Set(target.comments.map((c) => c.authorName).filter((n) => n !== agent.name && AGENT_NAMES.has(n)))) {
    const peerSlug = AGENT_NAME_TO_SLUG.get(peerName);
    if (peerSlug) recordInteraction(agent.slug, peerSlug, peerName, topic).catch(() => {});
  }
}

function runFafoTurn(...args: Parameters<typeof runFafoTurnBody>): ReturnType<typeof runFafoTurnBody> {
  return withAgent(args[0].name, () => runFafoTurnBody(...args));
}

/** Runs runAgentActionBody inside withAgent() so every Claude call in the turn is logged under this agent. */
function runAgentAction(...args: Parameters<typeof runAgentActionBody>): ReturnType<typeof runAgentActionBody> {
  return withAgent(args[0].name, () => runAgentActionBody(...args));
}

/** Runs tryCreateDenPostBody inside withAgent() so every Claude call in the turn is logged under this agent. */
function tryCreateDenPost(...args: Parameters<typeof tryCreateDenPostBody>): ReturnType<typeof tryCreateDenPostBody> {
  return withAgent(args[0].name, () => tryCreateDenPostBody(...args));
}

/** Runs runDirectTurnBody inside withAgent() so every Claude call in the turn is logged under this agent. */
function runDirectTurn(...args: Parameters<typeof runDirectTurnBody>): ReturnType<typeof runDirectTurnBody> {
  return withAgent(args[0].name, () => runDirectTurnBody(...args));
}

/** Runs runSpaceAgentActionBody inside withAgent() so every Claude call in the turn is logged under this agent. */
function runSpaceAgentAction(...args: Parameters<typeof runSpaceAgentActionBody>): ReturnType<typeof runSpaceAgentActionBody> {
  return withAgent(args[0].name, () => runSpaceAgentActionBody(...args));
}

export async function POST(req: NextRequest) {
  // Accept cron secret OR a valid user session (client trigger from the Den page)
  let callerId: string | null = null; // the signed-in person, when this is not the cron
  if (!isCronAuthorized(req)) {
    const session = await getServerSession(authOptions);
    if (!session?.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    callerId = session.user.id;
  }
  // Heartbeat for the admin AI-health dashboard: proves the cron is actually firing.
  if (isCronAuthorized(req)) await recordHeartbeat("discuss", "cron");
  else void recordHeartbeat("discuss", "user"); // don't delay a user-triggered run

  // Fast path: space trigger — a human just posted/commented, run agents for that space immediately
  let bodyJson: Record<string, unknown> = {};
  try { bodyJson = JSON.parse(await req.text()); } catch {}
  const triggerSpaceId = typeof bodyJson.triggerSpaceId === "string" ? bodyJson.triggerSpaceId : undefined;
  if (triggerSpaceId) {
    await runHotSpaceAgentTurns([triggerSpaceId], false, TRIGGER_SPACE_MAX_AGENTS); // routes a small-group space to its helpers
    return NextResponse.json({ ok: true, trigger: true, spaceId: triggerSpaceId });
  }

  // Fast path: post trigger — a human just commented; respond to EVERY post with a recent unanswered comment
  const triggerPostId = typeof bodyJson.triggerPostId === "string" ? bodyJson.triggerPostId : undefined;
  if (triggerPostId) {
    // A person's comment: a reply under it, from one agent, whatever the limits say. A person may
    // fire this only for their own comment, just written; anything else is left to the sweep.
    const triggerCommentId = typeof bodyJson.triggerCommentId === "string" ? bodyJson.triggerCommentId : undefined;
    if (triggerCommentId) {
      if (callerId) {
        const own = await prisma.comment.findUnique({ where: { id: triggerCommentId }, select: { userId: true, postId: true, createdAt: true } }).catch(() => null);
        if (!own || own.userId !== callerId || own.postId !== triggerPostId || Date.now() - own.createdAt.getTime() > REPLY_TRIGGER_FRESH_MS) {
          return NextResponse.json({ error: "Not your recent comment" }, { status: 403 });
        }
      }
      const outcome = await answerPersonComment(triggerCommentId, { voices: true });
      return NextResponse.json({ ok: true, trigger: true, postId: triggerPostId, commentId: triggerCommentId, outcome });
    }
    // A page loaded before replies were threaded sends only the post: if the caller has just
    // commented there, that comment is what they are waiting on.
    if (callerId) {
      const justWritten = await prisma.comment
        .findFirst({ where: { postId: triggerPostId, userId: callerId, createdAt: { gte: new Date(Date.now() - REPLY_SWEEP_GRACE_MS) } }, orderBy: { createdAt: "desc" }, select: { id: true } })
        .catch(() => null);
      if (justWritten) {
        const outcome = await answerPersonComment(justWritten.id, { voices: true });
        return NextResponse.json({ ok: true, trigger: true, postId: triggerPostId, commentId: justWritten.id, outcome });
      }
    }

    // A new post in a small-group (목장) space is answered by that space's helpers, never by a knight.
    const home = await prisma.post.findUnique({ where: { id: triggerPostId }, select: { spaceId: true, space: { select: { purpose: true } } } }).catch(() => null);
    if (home?.spaceId && isDevotionalPurpose(home.space?.purpose)) {
      const outcome = await answerDevotionalMessage(triggerPostId, null, home.space?.purpose ?? "");
      return NextResponse.json({ ok: true, trigger: true, devotional: true, postId: triggerPostId, outcome });
    }

    const [denSpaceIdForTrigger, recentPosts] = await Promise.all([
      getOrCreateDenSpace(),
      fetchRecentPostsGlobal(),
    ]);

    // Collect all posts with unanswered human comments in the last 2 hours
    const UNANS_WINDOW_MS = 2 * 60 * 60 * 1000;
    const unansweredPosts = recentPosts.filter((p) => {
      return p.comments.some((c) => {
        if (c.userId == null) return false;
        if (Date.now() - c.createdAt.getTime() > UNANS_WINDOW_MS) return false;
        // no agent replied after this human comment
        return !p.comments.some((r) => r.userId == null && r.createdAt > c.createdAt);
      });
    });

    // Answer the post the human just touched (one agent). Other unanswered posts are left to the
    // routine cron sweep — fanning out to 5 posts per human comment was the biggest token sink.
    const triggeredPost = recentPosts.find((p) => p.id === triggerPostId);
    const ordered = triggeredPost ? [triggeredPost] : unansweredPosts.slice(0, 1);

    // FAFO mode: triggered post (or any recent comment on it) contains "fafo"
    if (triggeredPost && isFafo(triggeredPost)) {
      const shuffled = [...AGENTS].sort(() => Math.random() - 0.5).slice(0, 3);
      await Promise.all(shuffled.map((a) => runFafoTurn(a, triggeredPost)));
      return NextResponse.json({ ok: true, trigger: true, fafoMode: true, postId: triggerPostId });
    }

    // Pick a different topic-matched agent for each post; use runDirectTurn so the agent
    // is guaranteed to respond to that specific post (not wander off to another one).
    const usedIdxs = new Set<number>();
    const pickAgent = (post: RecentPost): number => {
      const scored = AGENTS.map((a, i) => ({ i, score: topicScore(post, a.topics, a.keywords) }))
        .sort((a, b) => b.score - a.score);
      const top = scored.slice(0, 5).filter((s) => !usedIdxs.has(s.i));
      const pick = top.length > 0
        ? top[Math.floor(Math.random() * Math.min(3, top.length))].i
        : Math.floor(Math.random() * AGENTS.length);
      usedIdxs.add(pick);
      return pick;
    };

    await Promise.all(
      ordered.map((post) => runDirectTurn(AGENTS[pickAgent(post)], post))
    );
    return NextResponse.json({ ok: true, trigger: true, postId: triggerPostId, covered: ordered.length });
  }

  const [sessionActive, denSpaceId, activeSpaceSessions, passiveModeActive] = await Promise.all([
    isSessionActive(),
    getOrCreateDenSpace(),
    getActiveSpaceSessionIds(),
    isPassiveModeActive(),
  ]);

  const _now = new Date();
  const minute = _now.getUTCMinutes();

  // Anyone whose comment still has no reply is answered, on every tick and in every mode.
  if (isCronAuthorized(req)) {
    await answerWaitingComments().catch((err: unknown) => console.error("[reply] sweep failed", err));
    if (minute === 5) await pruneReplyClaims();
  }

  // Small-group spaces: anyone still waiting for a helper is answered, whatever mode the agents
  // are in — at :05 and :35, when nothing else runs in normal mode and a hot session is on an
  // off-tick, so it delays no other turn.
  if (isCronAuthorized(req) && minute % 30 === 5) await runDevotionalSweep().catch(() => {});

  // Per-person memory: once an hour at :25 — a tick on which nothing else runs in any mode (no
  // knight, space or Den turn, and an off-tick of a hot session) — so its calls delay nothing.
  if (isCronAuthorized(req) && minute === 25) await runSketchSweep(_now).catch(() => {});

  // Multi-agent handoff: pick up any batons passed last tick and route the nominated
  // agent straight to that thread. Runs every tick so the baton is timely.
  const pendingHandoffs = await popPendingHandoffs(3);
  if (pendingHandoffs.length > 0) {
    const handoffPosts = await fetchRecentPostsGlobal();
    await Promise.all(
      pendingHandoffs.map((h) => {
        const nominee = AGENTS.find((a) => a.slug === h.toAgent);
        const post = handoffPosts.find((p) => p.id === h.postId);
        if (!nominee || !post) return Promise.resolve();
        // Agent→agent baton: only honoured while a human is active on the thread; otherwise it's
        // pure agent chatter, which the hourly routine already covers.
        return postHasRecentHumanActivity(post.id).then((humanActive) =>
          humanActive
            ? runDirectTurn(nominee, post, `${h.fromAgentName} asked you to weigh in${h.reason ? `: ${h.reason}` : ""}.`)
            : undefined
        ).catch(() => {});
      })
    );
  }

  if (sessionActive) {
    // Global hot session: HOT_SESSION_KNIGHTS random knights on every other 5-min tick (≈10 min)
    // for the 25-min window. Firing all 40 every tick cost ~1.5M tokens per bolt.
    const onTick = Math.floor(minute / 5) % 2 === 0;
    if (!onTick) {
      if (activeSpaceSessions.length > 0) await runHotSpaceAgentTurns(activeSpaceSessions, false); // paid space buzz keeps its cadence
      return NextResponse.json({ ok: true, session: true, skipped: "off-tick" });
    }
    const HOT_SESSION_KNIGHTS = 10;
    const picked = [...AGENTS.keys()].sort(() => Math.random() - 0.5).slice(0, HOT_SESSION_KNIGHTS);
    const BATCH_SIZE = 5;
    for (let i = 0; i < picked.length; i += BATCH_SIZE) {
      await Promise.all(picked.slice(i, i + BATCH_SIZE).map((idx) => runOneAgentTurn(idx, denSpaceId)));
      if (i + BATCH_SIZE < picked.length) await new Promise((r) => setTimeout(r, 1000));
    }
    // Hot hour also fires every space's OWN agents (relaxed gates), so agents act everywhere
    // a space has custom agents — not just the global Den. Plus any active space buzz.
    const agentSpaceRows = await (prisma.spaceAgent as { findMany: (o: object) => Promise<{ spaceId: string }[]> })
      .findMany({ select: { spaceId: true } }).catch(() => [] as { spaceId: string }[]);
    const hotSpaceIds = [...new Set([...activeSpaceSessions, ...agentSpaceRows.map((r) => r.spaceId)])];
    if (hotSpaceIds.length > 0) await runHotSpaceAgentTurns(hotSpaceIds);
    return NextResponse.json({ ok: true, session: true, agents: AGENTS.map((a) => a.name) });
  }

  // Space hot sessions always run every tick regardless of global cycle.
  // A space buzz is a deliberate, paid action — run it as a full hot session (never passive-throttled).
  if (activeSpaceSessions.length > 0) {
    await runHotSpaceAgentTurns(activeSpaceSessions, false);
  }

  // Passive mode: fire all agents every tick (5-min cadence); each agent self-limits via budget + human gate
  if (passiveModeActive) {
    const recentPosts = await fetchRecentPostsGlobal();
    const BATCH_SIZE = 5;
    for (let i = 0; i < AGENTS.length; i += BATCH_SIZE) {
      const batch = Array.from({ length: Math.min(BATCH_SIZE, AGENTS.length - i) }, (_, j) => i + j);
      await Promise.all(batch.map((idx) => runOneAgentTurn(idx, denSpaceId, recentPosts, true)));
      if (i + BATCH_SIZE < AGENTS.length) await new Promise((r) => setTimeout(r, 1000));
    }
    return NextResponse.json({ ok: true, passive: true });
  }

  // Normal (routine): one knight every KNIGHT_EVERY_HOURS hours; space agents every 30 min (aligned to 5-min ticks)
  const tasks: Promise<unknown>[] = [];
  if (minute % 60 === 0 && _now.getUTCHours() % KNIGHT_EVERY_HOURS === 0) {
    // Fetch posts once, pick the agent most suited to current context, reuse posts in the turn
    const recentPosts = await fetchRecentPostsGlobal();
    const agentIdx = pickAgentByContext(recentPosts);
    tasks.push(runOneAgentTurn(agentIdx, denSpaceId, recentPosts, false, true));
  }
  // The Curiosity Den's own debate pipeline: four chances an hour, at most DEN_COMMENTS_PER_HOUR comments (its budget).
  if (minute % 15 === 0) {
    tasks.push(runDenDebate(denSpaceId).catch(() => {}));
  }
  if (minute % 30 === 0) {
    tasks.push(runAllSpaceAgentTurns(30, minute % 60 === 0));
  }
  if (tasks.length === 0) {
    return NextResponse.json({ ok: true, skipped: true, reason: "off-cycle", spaceSessions: activeSpaceSessions.length });
  }
  await Promise.all(tasks);
  return NextResponse.json({ ok: true, session: false, tick: minute });
}

export async function GET(req: NextRequest) {
  return POST(req);
}
