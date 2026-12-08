import { describe, expect, it } from "vitest";
import { privacyProcessor, scrub, type Message } from "./telemetry-privacy";

const ARTICLE = "Residents said the water point near the clinic behind Tawila market had been dry for nine days.";

function span(tags: Record<string, string>, input: Message[], output: Message[] = []) {
  return { input, output, getTag: (key: string) => tags[key] };
}

describe("the privacy processor", () => {
  it.each([
    ["pasted", { input_kind: "pasted" }],
    ["missing", {}],
    ["unknown", { input_kind: "reader" }],
  ])("withholds every message when input_kind is %s", (_label, tags) => {
    const s = span(tags, [{ role: "user", content: ARTICLE }], [{ role: "assistant", content: { quote: ARTICLE } }]);
    expect(s.input[0]!.content).toContain("water point");
    const out = privacyProcessor(s)!;
    expect(out).toBe(s);
    expect(out.input).toEqual([{ role: "user", content: `[withheld: reader text, ${ARTICLE.length} characters]` }]);
    expect(out.output[0]!.content).toMatch(/^\[withheld: reader text, \d+ characters\]$/);
    expect(JSON.stringify(out.input) + JSON.stringify(out.output)).not.toContain("water point");
  });

  it("sends topic and link text, scrubbed of emails, phone numbers and URL queries", () => {
    const text = "Sudan aid; mail ana.k@example.org or call +44 20 7946 0958; see https://news.example.org/a/b?token=s3cret#x";
    for (const kind of ["topic", "link"]) {
      const out = privacyProcessor(span({ input_kind: kind }, [{ role: "user", content: text }]))!;
      const sent = out.input[0]!.content as string;
      expect(sent).toContain("Sudan aid");
      expect(sent).toContain("https://news.example.org/a/b");
      for (const secret of ["ana.k@example.org", "7946", "s3cret", "?token", "#x"]) expect(sent).not.toContain(secret);
    }
  });

  it("leaves dates and figures in public text alone", () => {
    expect(scrub("Fighting from 2023-04-15 to 2024-01-10 displaced 1,500,000 people.")).toBe(
      "Fighting from 2023-04-15 to 2024-01-10 displaced 1,500,000 people.",
    );
  });

  it("never throws: a span it cannot read sends nothing", () => {
    const unreadable = { input: [{ content: ARTICLE }], output: [], getTag: () => { throw new Error(ARTICLE); } };
    const out = privacyProcessor(unreadable)!;
    expect(out.input).toEqual([]);

    const frozen = Object.freeze({ input: [{ content: ARTICLE }], output: [], getTag: () => { throw new Error("x"); } });
    expect(privacyProcessor(frozen as never)).toBeNull();
  });
});

describe("what else a span carries", () => {
  it("sends a message's role only when it is a known one", () => {
    const out = privacyProcessor(span({ input_kind: "pasted" }, [{ role: ARTICLE, content: "x" }, { role: "user", content: "y" }]))!;
    expect(out.input[0]).not.toHaveProperty("role");
    expect(out.input[1]!.role).toBe("user");
  });

  it("allows only listed tag keys, and no free text in their values", async () => {
    const { allowedTags } = await import("./telemetry");
    expect(allowedTags({ status: "ok", kept: 3, model: "claude-haiku-4-5-20251001", reasons: "figure not in the quoted text; offers no quote" })).toEqual({
      status: "ok",
      kept: 3,
      model: "claude-haiku-4-5-20251001",
      reasons: "figure not in the quoted text; offers no quote",
    });
    expect(allowedTags({ status: ARTICLE, outcome: "ok\nerror", kept: Number.NaN, headline: "ok", pass: { a: 1 } })).toEqual({});
  });
});
