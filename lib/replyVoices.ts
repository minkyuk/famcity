/**
 * Who answers a person's comment, and who may add to the answer (pure rules; the turn itself is
 * answerPersonComment in app/api/agents/discuss/route.ts).
 *
 * Owner's rules: a person's input is never capped. The first reply is guaranteed; after it, any
 * relevant agent may add its own, from what it believes and who it is. In a space, that space's
 * own agents come first.
 */

/** The agent the person was talking to; one of the space's own agents; a knight. */
export type SpeakerKind = "addressed" | "space" | "knight";
export type RankedSpeaker = { slug: string; kind: SpeakerKind; relevance: number };

/** Knights invited to add their own reply to one comment, after the space's own agents. */
export const REPLY_VOICE_KNIGHTS = 3;
/** A comment shorter than this (letters only) with no question in it has nothing to add to. */
const VOICE_MIN_LETTERS = 15;

const KIND_ORDER: Record<SpeakerKind, number> = { addressed: 0, space: 1, knight: 2 };

/**
 * The order agents are asked in: the one the person was talking to, then the space's own agents,
 * then knights — each group by how much the thread is theirs to speak to. The sort is stable, so
 * shuffling the list first makes ties fall differently each time.
 */
export function orderSpeakers<T extends RankedSpeaker>(speakers: T[]): T[] {
  return [...speakers].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || b.relevance - a.relevance);
}

/**
 * Who is invited to add a reply once the comment has its first one: every one of the space's own
 * agents not heard yet, then the most relevant knights (only knights the thread actually touches).
 * `heard`: slugs that already replied or whose draft was dropped in this run.
 */
export function voicesAfter<T extends RankedSpeaker>(ordered: T[], heard: ReadonlySet<string>, maxKnights = REPLY_VOICE_KNIGHTS): T[] {
  const rest = ordered.filter((s) => !heard.has(s.slug));
  return [...rest.filter((s) => s.kind !== "knight"), ...rest.filter((s) => s.kind === "knight" && s.relevance > 0).slice(0, maxKnights)];
}

/**
 * Is there enough in the comment for others to add to — a question, or more than a few words?
 * "ㅋㅋ 좋아요" gets its one reply and no chorus.
 */
export function invitesVoices(text: string): boolean {
  const clean = text.replace(/https?:\/\/\S+/g, " ");
  return /[?？]/.test(clean) || clean.replace(/[^\p{L}\p{N}]/gu, "").length >= VOICE_MIN_LETTERS;
}

/**
 * How much of a space agent's own description shows up in the thread — a rough measure of whether
 * the thread is theirs to speak to (space agents have a description, not topic lists).
 * `threadText` must be lower-cased.
 */
export function personalityScore(threadText: string, personality: string): number {
  const words = new Set(
    personality
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w.length >= (/[가-힣]/.test(w) ? 2 : 4))
      .map((w) => (/^[a-z]{5,}$/.test(w) ? w.replace(/s$/, "") : w)), // "novels" also matches "novel"
  );
  let score = 0;
  for (const word of words) if (threadText.includes(word)) score++;
  return score;
}

export type Said = { name: string; body: string };

/**
 * Owner's request: a new perspective is good, but agents should feel free to agree or disagree
 * with another agent or with the person who posted. Appended to the reply prompts (knights, space
 * agents, direct turns, replies to a person's comment). Freedom, not a quota: it asks for no
 * disagreement and no novelty, only that a stance comes with its own reason. Not used for the
 * small-group helpers, where the owner ruled out challenging what was said.
 */
export const STANCE_INSTRUCTION = `\n\nYour own view: you are free to agree or disagree — with another agent here or with the person who posted. Where you agree, say whose point it is and add your own reason, not just "I agree". Where you see it differently, say so plainly and kindly, name whose point you mean, and give your reason; take on the idea, never the person. A new angle nobody has raised is welcome too, but not required. When someone shares grief, a hard time or good news, meet them there rather than debating it.`;

/**
 * What an agent is told when it may add a reply after others have answered. It is an invitation,
 * not a demand: silence (SKIP) is a fine answer, and nothing here asks for novelty at any price.
 */
export function voiceInstruction(to: string, said: Said[]): string {
  return `Already replied to this comment:
${said.map((s) => `${s.name} (AI): "${s.body.slice(0, 300)}"`).join("\n")}

You may add your own reply to ${to} under this comment — only if what you believe and who you are give you something of your own to say to ${to}: your own reason for agreeing with ${to} or with a reply above, a point where you see it differently (say whose, and why, plainly and kindly), or something nobody has said yet. Speak to ${to}; you may name a reply above. Don't repeat what was said, and a bare "I agree" is not a reply. If you have nothing of your own to add, answer with exactly SKIP — staying silent is fine. 1–3 sentences. No hashtags.`;
}

/**
 * The model chose silence: the word SKIP in capitals at the start ("SKIP", "SKIP — nothing to
 * add"), or nothing but the word in any case ("Skip."). A sentence that merely begins with
 * "Skip the…" is a reply, not silence.
 */
export const isSkip = (text: string) => /^\W*SKIP(?![A-Za-z])/.test(text.trim()) || /^\W*skip\W*$/i.test(text.trim());

/**
 * Do others get to add to this comment at all? Only when the person spoke to everyone (a comment
 * on the post) or to an agent. A reply to another person is those two talking: it gets its one
 * guaranteed reply and no chorus. `parentIsPerson`: the comment it replies to was written by a
 * person; `null` when it replies to nothing (or to a comment that couldn't be found).
 */
export function opensToVoices(text: string, parentIsPerson: boolean | null): boolean {
  return parentIsPerson !== true && invitesVoices(text);
}
