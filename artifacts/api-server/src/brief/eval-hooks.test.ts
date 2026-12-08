import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modelBrief, modelText, stubRetrieval } from "../test/harness";

const { create } = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("@workspace/integrations-anthropic-ai", () => ({ anthropic: { messages: { create } } }));

import { buildBrief, generateFromCoverage, type Retrieve } from "./generate";
import { SYSTEM_PROMPT } from "./prompt";
import { searchCoverage, type Coverage } from "./retrieval";

const ORIENTATION = { inScope: true, what: "A war.", where: "Sudan.", who: "Two armies.", whyItMatters: "Millions need aid." };
const answer = (text: string) => ({ ...modelText(text), usage: { input_tokens: 1, output_tokens: 1 } });
const isProvider = (url: string) => !url.includes("nominatim.openstreetmap.org");

let recorded: Coverage;
let fetchMock: ReturnType<typeof stubRetrieval>;
beforeEach(async () => {
  create.mockReset();
  fetchMock = stubRetrieval();
  // A recording, as the evaluation keeps one: retrieved once, then replayed.
  recorded = await searchCoverage("Sudan El Fasher aid");
  fetchMock.mockClear();
});
afterEach(() => vi.unstubAllGlobals());

describe("hooks for the evaluation", () => {
  it("replay recorded sources through buildBrief: no provider is reached, the model still is", async () => {
    create.mockImplementation(async (params: { system: string }) =>
      answer(params.system === SYSTEM_PROMPT ? JSON.stringify(modelBrief()) : JSON.stringify(ORIENTATION)),
    );
    const retrieve = vi.fn<Retrieve>(async () => recorded);
    const brief = await buildBrief({ topic: "Sudan El Fasher aid" }, () => {}, { retrieve });
    expect(brief.headline).toEqual(expect.any(String));
    expect(retrieve).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalled();
    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls.filter(isProvider)).toEqual([]);
  });

  it("hand the article the reader supplied to the replay, so it can be placed among the recorded sources", async () => {
    create.mockImplementation(async (params: { system: string }) =>
      answer(params.system === SYSTEM_PROMPT ? JSON.stringify(modelBrief()) : JSON.stringify(ORIENTATION)),
    );
    const retrieve = vi.fn<Retrieve>(async () => recorded);
    await buildBrief({ topic: "Sudan", article: { text: "An article about El Fasher. ".repeat(4), url: "https://news.example.org/a" } }, () => {}, { retrieve });
    expect(retrieve.mock.calls[0]![1]).toMatchObject({ kind: "article", text: expect.stringContaining("El Fasher") });
  });

  it("show the raw writer text of every attempt, the failed one included", async () => {
    let writes = 0;
    create.mockImplementation(async () => answer(++writes === 1 ? "not json, CANARY" : JSON.stringify(modelBrief())));
    const seen: Array<[string, number]> = [];
    const invalid: number[] = [];
    await generateFromCoverage(recorded, { topic: "Sudan El Fasher aid", hasArticle: false }, () => {}, undefined, undefined, {
      onRaw: (raw, attempt) => seen.push([raw, attempt]),
      onInvalid: (attempt) => invalid.push(attempt),
    });
    expect(seen.map(([, n]) => n)).toEqual([1, 2]);
    expect(seen[0]![0]).toBe("not json, CANARY");
    // The retry succeeded, but the failed first attempt is still reported.
    expect(invalid).toEqual([1]);
  });

  it("never let the hook change the brief", async () => {
    create.mockImplementation(async () => answer(JSON.stringify(modelBrief())));
    const result = await generateFromCoverage(recorded, { topic: "Sudan El Fasher aid", hasArticle: false }, () => {}, undefined, undefined, {
      onRaw: () => {
        throw new Error("detector bug");
      },
    });
    expect(result.stats.attempts).toBe(1);
  });
});
