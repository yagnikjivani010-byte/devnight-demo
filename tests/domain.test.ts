import { describe, expect, it } from "vitest";
import {
  buildMarkdownReport,
  mergeVerification,
  parseAgentRecommendations,
  parseRecommendation,
  pendingReviewEntries,
  reportFilename,
  type Issue,
} from "../src/domain.js";

const issue: Issue = {
  number: 7,
  title: "Login crashes on empty password",
  body: "Submitting an empty password causes a server error.",
  labels: ["bug"],
  url: "https://github.com/acme/demo/issues/7",
};

describe("recommendation validation", () => {
  it("accepts valid labels and marks low-confidence results for review", () => {
    const result = parseRecommendation({
      category: "Bug",
      priority: "High",
      explanation: "The login action crashes on a documented input.",
      confidence: 0.55,
    }, issue.number);
    expect(result.category).toBe("Bug");
    expect(result.needsReview).toBe(true);
  });

  it("rejects unknown category, priority, and confidence", () => {
    expect(() => parseRecommendation({ category: "Other", priority: "Low", explanation: "Enough words here.", confidence: 0.9 }, 7)).toThrow("category");
    expect(() => parseRecommendation({ category: "Bug", priority: "Urgent", explanation: "Enough words here.", confidence: 0.9 }, 7)).toThrow("priority");
    expect(() => parseRecommendation({ category: "Bug", priority: "Low", explanation: "Enough words here.", confidence: 2 }, 7)).toThrow("confidence");
  });

  it("marks missing recommendations for review instead of omitting issues", () => {
    const recommendations = parseAgentRecommendations('{"recommendations":[]}', [issue]);
    expect(recommendations).toHaveLength(1);
    expect(recommendations[0]?.needsReview).toBe(true);
    expect(recommendations[0]?.issueNumber).toBe(7);
  });

  it("rejects duplicate recommendations and unknown issue references", () => {
    const good = { issueNumber: 7, category: "Bug", priority: "High", explanation: "Crash is an error.", confidence: 0.9 };
    expect(() => parseAgentRecommendations(JSON.stringify({ recommendations: [good, good] }), [issue])).toThrow("Duplicate");
    expect(() => parseAgentRecommendations(JSON.stringify({ recommendations: [{ ...good, issueNumber: 8 }] }), [issue])).toThrow("unknown issue");
  });
});

describe("verification and reports", () => {
  it("flags missing or rejected verification for human review", () => {
    const recommendation = parseRecommendation({ category: "Bug", priority: "High", explanation: "The issue reports a reproducible crash.", confidence: 0.9 }, 7);
    const result = mergeVerification([recommendation], '{"reviews":[{"issueNumber":7,"approved":false,"note":"Not enough evidence."}]}');
    expect(result[0]?.needsReview).toBe(true);
    expect(result[0]?.explanation).toContain("Not enough evidence");
  });

  it("generates a timestamped report containing issue details and review queue", () => {
    const at = new Date("2026-03-01T02:03:04.567Z");
    const recommendation = parseRecommendation({ category: "Bug", priority: "Critical", explanation: "The core sign-in flow fails consistently.", confidence: 0.6 }, 7);
    const pending = pendingReviewEntries([issue], [recommendation]);
    const report = buildMarkdownReport("acme/demo", at, [{ issue, recommendation }], pending);
    expect(report).toContain("# DevNight Issue Triage Report");
    expect(report).toContain("**Category:** Bug");
    expect(report).toContain("**Priority:** Critical");
    expect(report).toContain("#7 Login crashes");
    expect(report).toContain("Pending human reviews");
    expect(reportFilename(at)).toContain("2026-03-01T02-03-04-567Z");
  });
});
