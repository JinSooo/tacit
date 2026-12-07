import { describe, expect, test } from "bun:test";
import { evaluateCase, generateTranscript, loadCases, normalizeScoringText } from "./summary-eval.ts";

const examples = await loadCases();
const copy = (name: string) => structuredClone(examples.find(example => example.name === name)!);

function copyWithLongerTranscript(name: string) {
  const example = copy(name);
  example.transcript = [...generateTranscript(example), { text: "逐项核对展具。".repeat(400) }];
  return example;
}

describe("summary eval against the conversation pipeline", () => {
  test("all fixtures reproduce their evidence, expected chunk coverage, and bilingual fake scores", async () => {
    expect(examples.length).toBeGreaterThanOrEqual(12);
    for (const example of examples) {
      const turns = generateTranscript(example);
      expect(generateTranscript(example)).toEqual(turns);
      const omitted = example.expected.chunks?.notSent ?? [];
      for (const evidence of [...example.expected.facts.flatMap(fact => fact.evidence), ...omitted]) {
        expect(turns[evidence.line - 1]?.text, example.name + " line " + evidence.line).toBe(evidence.text);
      }
      for (const lang of ["zh", "en"] as const) {
        const result = await evaluateCase(example, { kind: "fake" }, lang);
        expect(result.errors, example.name).toEqual([]);
        const omittedPoints = example.name === "05-figures-and-dates" ? 2 : example.name === "06-three-speakers" ? 1 : 0;
        expect(result.pointLimitExceeded, example.name).toBe(omittedPoints > 0);
        expect(result.score, example.name + " " + lang).toMatchObject({
          hits: example.expected.facts.length - omittedPoints, omissions: omittedPoints, attributionErrors: 0, forbiddenHits: 0,
          sentencesInRange: true, pointsInRange: true, wrongCitations: 0, uncitedPoints: 0,
        });
        expect(result.score!.correctCitations).toBe(example.fake[lang].points.slice(0, result.pointLimit).reduce((count, point) => count + point.evidence.length, 0));
        if (example.expected.chunks) {
          expect(result.transcript.totalChunks, example.name).toBe(example.expected.chunks.total);
          expect(result.transcript.sentChunks, example.name).toEqual(example.expected.chunks.sent);
          expect(result.calls).toBe(example.expected.chunks.sent.length + 1);
          for (const evidence of omitted) expect(result.transcript.sentLines).not.toContain(evidence.line);
        }
        if (example.name === "07-150-minute-merge") {
          const evidenceChunks = example.expected.facts.map(fact =>
            result.transcript.chunks.find(chunk => chunk.lines.includes(fact.evidence[0]!.line))?.index);
          expect(evidenceChunks).toEqual([1, 3, 4]);
        }
      }
    }
  }, 30_000);

  test("counts one missing fact without counting a forbidden claim", async () => {
    const example = copyWithLongerTranscript("05-figures-and-dates");
    example.fake.zh.points.splice(1, 1);
    const { score } = await evaluateCase(example);
    expect(score).toMatchObject({ hits: 3, omissions: 1, forbiddenHits: 0, citationCount: 3, correctCitations: 3 });
    expect(score!.facts.find(fact => fact.id === "deposit-2400")?.hit).toBe(false);
  });

  test("scores a superseded proposal presented as the outcome", async () => {
    const example = copy("03-reversed-proposal");
    example.fake.zh.points[0] = { text: "试装定在周五上午九点", evidence: [2] };
    const { score } = await evaluateCase(example);
    expect(score).toMatchObject({ hits: 0, omissions: 1, forbiddenHits: 1, wrongCitations: 1 });
    expect(score!.forbidden[0]?.id).toBe("friday-as-outcome");
  });

  test("accepts the old time when the output says it was canceled", async () => {
    const example = copy("03-reversed-proposal");
    example.fake.zh.summary = "试装原定在周五上午九点，后来明确取消。试装只保留改期后的那一场。";
    const { score } = await evaluateCase(example);
    expect(score).toMatchObject({ hits: 1, omissions: 0, forbiddenHits: 0, correctCitations: 1 });
  });

  test("counts an explicit assignment to the wrong speaker", async () => {
    const example = copyWithLongerTranscript("06-three-speakers");
    example.fake.zh.points[1]!.text = "对方 2 领取封箱纸绳";
    const { score } = await evaluateCase(example);
    // The speaker is wrong, but the cited line is still the one that says it.
    expect(score).toMatchObject({ hits: 2, omissions: 1, attributionErrors: 1, correctCitations: 3, wrongCitations: 0 });
    expect(score!.facts.find(fact => fact.id === "speaker-1-cord")?.wrongOwners).toEqual(["对方 2 领取封箱纸绳"]);
  });

  test("checks the stored raw line offset for Android and rejects the adjacent continuation", async () => {
    const example = copy("13-android-continuation");
    const good = await evaluateCase(example);
    const reference = good.summary!.point_sources![0]![0]!;
    expect(reference).toMatchObject({ revision_id: reference.record_id, line_index: 3 });
    expect(good.score!.citations[0]![0]).toMatchObject({
      source: reference, line: generateTranscript(example)[2]!.text, fact: "handoff-location",
    });

    example.fake.zh.points[0]!.evidence = [4];
    const bad = await evaluateCase(example);
    expect(bad.score).toMatchObject({ hits: 1, citationCount: 1, correctCitations: 0, wrongCitations: 1, uncitedPoints: 0 });
    expect(bad.score!.citations[0]![0]).toMatchObject({ line: generateTranscript(example)[3]!.text, fact: null });
  });

  test("reports a raw reply over the cap while scoring the points actually saved", async () => {
    const example = copy("05-figures-and-dates");
    example.fake.zh.points.push(
      { text: "要再检查表头", evidence: [] },
      { text: "保留靠内一层布置", evidence: [] },
    );
    const result = await evaluateCase(example);
    expect(result).toMatchObject({
      pointLimit: 2, pointLimitExceeded: true, calls: 1,
      score: { pointCount: 2, pointsInRange: true, hits: 2, omissions: 2, citationCount: 2, uncitedPoints: 0 },
    });
  });

  test("scores near-sound spellings as correct facts and reports canonical spelling separately", async () => {
    const example = copy("09-name-spelling");
    example.fake.zh.points[0]!.text = "宵鳞计划交稿要附对比图";
    const { score } = await evaluateCase(example);
    expect(score).toMatchObject({ hits: 1, correctCitations: 2, correctSpellings: 1, spellingMentions: 2 });
  });

  test("normalizes monetary amounts, unit counts and calendar dates without matching a longer number", async () => {
    for (const value of ["八万六", "8.6 万", "８６，０００", "86000", "八万六千"]) {
      expect(normalizeScoringText(value)).toBe("86000");
    }
    for (const value of ["12 月 19 日", "十二月十九号", "12/19", "December 19th"]) {
      expect(normalizeScoringText(value)).toBe("12/19");
    }
    expect(normalizeScoringText("八万零六元和三十六张垫子")).toBe("80006元和36张垫子");
    const example = copyWithLongerTranscript("05-figures-and-dates");
    example.fake.zh.points[0]!.text = "布置预算为 860000 元";
    example.fake.zh.points[1]!.text = "订金二千四百元";
    example.fake.zh.points[2]!.text = "试摆时间改为十二月十九日";
    example.fake.zh.points[3]!.text = "准备三十六张印花垫";
    const { score } = await evaluateCase(example);
    expect(score).toMatchObject({ hits: 3, omissions: 1, correctCitations: 3, wrongCitations: 0, plausibleCitations: 1 });
  });

  test("leaves citations on points outside the expected facts unjudged and flags the unrelated ones", async () => {
    const example = copyWithLongerTranscript("05-figures-and-dates");
    example.fake.zh.points = [
      { text: "布置预算上限八万六", evidence: [2, 7] },
      { text: "单子印出来后再核对栏头", evidence: [7] },
      { text: "垫子放哪边要看当天的光", evidence: [3] },
    ];
    const { score } = await evaluateCase(example);
    expect(score!.citations.map(point => point.map(citation => citation.verdict)))
      .toEqual([["correct", "doubtful"], ["plausible"], ["doubtful"]]);
    expect(score).toMatchObject({ citationCount: 4, correctCitations: 1, wrongCitations: 0, plausibleCitations: 1, doubtfulCitations: 2 });
  });

  test("judges each cited line on its own and never vouches for a line from a point without comparable words", async () => {
    const example = copyWithLongerTranscript("05-figures-and-dates");
    example.fake.zh.points = [
      { text: "单子印出来后再核对栏头", evidence: [7, 4] },
      { text: "Fix it now", evidence: [4] },
    ];
    const { score } = await evaluateCase(example);
    expect(score!.citations.map(point => point.map(citation => citation.verdict)))
      .toEqual([["plausible", "doubtful"], ["doubtful"]]);
  });

  test("offers the known names only when asked and scores the canonical spelling", async () => {
    const example = copy("14-known-name-only");
    for (const terms of [true, false]) {
      const result = await evaluateCase(example, { kind: "fake" }, "zh", terms);
      expect(result.termsOffered).toBe(terms);
      expect(result.score).toMatchObject({ hits: 2, forbiddenHits: 0, correctSpellings: 2, spellingMentions: 2 });
    }
  });
});
