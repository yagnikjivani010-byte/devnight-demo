import type { ModelProvider } from "@future-agi/omega-core";
import type { Issue } from "./domain.js";

export const MOCK_ISSUES: Issue[] = [
  {
    number: 101,
    title: "Login crashes when password is empty",
    body: "Submitting an empty password produces a server error instead of a validation message.",
    labels: ["bug", "login"],
    url: "mock://devnight/issues/101",
  },
  {
    number: 102,
    title: "Add a dark mode option",
    body: "Please add a dark theme so the interface is easier to use at night.",
    labels: ["enhancement", "ui"],
    url: "mock://devnight/issues/102",
  },
  {
    number: 103,
    title: "Document local development setup",
    body: "The README does not explain how to install dependencies and run the test suite.",
    labels: ["documentation"],
    url: "mock://devnight/issues/103",
  },
  {
    number: 104,
    title: "Does the app support single sign-on?",
    body: "I could not find information about SSO support.",
    labels: ["question"],
    url: "mock://devnight/issues/104",
  },
];

const MOCK_RESPONSES: Record<string, string> = {
  "issue-scanner": JSON.stringify({ issues: MOCK_ISSUES }),
  triage: JSON.stringify({ recommendations: [
    { issueNumber: 101, category: "Bug", priority: "High", explanation: "The issue describes a reproducible server error in the login flow.", confidence: 0.96 },
    { issueNumber: 102, category: "Feature", priority: "Medium", explanation: "The request asks for a new user-interface theme capability.", confidence: 0.92 },
    { issueNumber: 103, category: "Documentation", priority: "Low", explanation: "The issue identifies missing setup and test instructions in the README.", confidence: 0.94 },
    { issueNumber: 104, category: "Question", priority: "Low", explanation: "The issue asks whether SSO is supported but gives no product evidence.", confidence: 0.48 },
  ] }),
  verifier: JSON.stringify({ reviews: [
    { issueNumber: 101, approved: true, note: "The reported server error supports a Bug classification and High priority." },
    { issueNumber: 102, approved: true, note: "The request clearly describes a new feature." },
    { issueNumber: 103, approved: true, note: "The requested change is specifically documentation." },
    { issueNumber: 104, approved: false, note: "The repository issue does not establish current SSO behavior; please review manually." },
  ] }),
  reporter: "MOCK MODE report agent: these are deterministic demonstration results, not AI-generated recommendations.",
};

/** Local deterministic model stub. It performs no network request and calls no paid model service. */
export function createMockProvider(): ModelProvider {
  return {
    id: "devnight-mock",
    supports: ["text"],
    async generate(request) {
      const content = MOCK_RESPONSES[request.agent.id];
      if (!content) throw new Error(`No deterministic mock response is defined for agent ${request.agent.id}`);
      return { content };
    },
  };
}
