import { matchKeywords, type KeywordMatchResult } from "./keyword-matcher";

interface MatchRule {
  matchAnyWord: boolean;
  keywords: string[];
  wholeWordMatch: boolean;
}

const NO_MATCH: KeywordMatchResult = { matched: false, matchedKeyword: null };

/**
 * Whether a campaign answers this comment. "Any word" campaigns answer every
 * comment on a post, but a reply inside a thread ("thanks" under our own
 * answer) only when it contains a keyword.
 */
export function matchComment(
  rule: MatchRule,
  text: string,
  isThreadReply = false
): KeywordMatchResult {
  const byKeyword =
    rule.keywords.length > 0
      ? matchKeywords(text, rule.keywords, rule.wholeWordMatch)
      : NO_MATCH;
  if (byKeyword.matched) return byKeyword;
  return { matched: rule.matchAnyWord && !isThreadReply, matchedKeyword: null };
}

/**
 * Whether a campaign answers this DM. "Any word" is about comments: when the
 * campaign also has keywords, only those trigger it here, so every other
 * message still reaches the AI.
 */
export function matchMessage(rule: MatchRule, text: string): KeywordMatchResult {
  if (rule.keywords.length > 0)
    return matchKeywords(text, rule.keywords, rule.wholeWordMatch);
  return { matched: rule.matchAnyWord, matchedKeyword: null };
}
