import assert from "node:assert/strict";
import test from "node:test";
import {
  buildYtDlpArgs,
  classifyYtDlpFailure,
} from "../src/youtubeImport.js";

test("enables the bundled Node runtime for YouTube challenges", () => {
  const args = buildYtDlpArgs(
    "https://www.youtube.com/watch?v=test-video",
    "/tmp/import-test",
  );
  const runtimeFlagIndex = args.indexOf("--js-runtimes");

  assert.notEqual(runtimeFlagIndex, -1);
  assert.equal(args[runtimeFlagIndex + 1], "node");
  assert.equal(args.includes("--no-warnings"), false);
  assert.equal(args.at(-1), "https://www.youtube.com/watch?v=test-video");
});

test("passes an explicitly mounted YouTube cookie file to yt-dlp", () => {
  const args = buildYtDlpArgs(
    "https://www.youtube.com/watch?v=test-video",
    "/tmp/import-test",
    "/secrets/youtube/cookies.txt",
  );
  const cookiesFlagIndex = args.indexOf("--cookies");

  assert.notEqual(cookiesFlagIndex, -1);
  assert.equal(
    args[cookiesFlagIndex + 1],
    "/secrets/youtube/cookies.txt",
  );
  assert.equal(args.at(-1), "https://www.youtube.com/watch?v=test-video");
});

test("does not require YouTube cookies for local development", () => {
  const args = buildYtDlpArgs(
    "https://www.youtube.com/watch?v=test-video",
    "/tmp/import-test",
  );

  assert.equal(args.includes("--cookies"), false);
});

test("classifies YouTube human-verification failures without logging URLs", () => {
  const error = classifyYtDlpFailure(
    "ERROR: [youtube] Sign in to confirm you're not a bot. " +
      "See https://www.youtube.com/watch?v=sensitive-id",
  );

  assert.equal(error.status, 422);
  assert.equal(
    error.message,
    "YouTube requires sign-in or human verification for this video.",
  );
  assert.equal(error.diagnostic?.includes("https://"), false);
  assert.equal(error.diagnostic?.includes("[url]"), true);
});

test("classifies unavailable and network failures separately", () => {
  const unavailable = classifyYtDlpFailure(
    "ERROR: [youtube] abc: Video unavailable",
  );
  const network = classifyYtDlpFailure(
    "ERROR: Unable to download webpage: Failed to resolve www.youtube.com",
  );

  assert.equal(unavailable.status, 422);
  assert.equal(
    unavailable.message,
    "This YouTube video is private, restricted, or unavailable.",
  );
  assert.equal(network.status, 502);
  assert.equal(network.message, "Unable to reach YouTube from this server.");
});

test("keeps duration and JavaScript runtime failures actionable", () => {
  const duration = classifyYtDlpFailure(
    "ERROR: Video does not pass filter duration <= 900",
  );
  const runtime = classifyYtDlpFailure(
    "WARNING: No supported JavaScript runtime could be found",
  );

  assert.equal(duration.status, 413);
  assert.equal(duration.message, "Use a YouTube video shorter than 15 minutes.");
  assert.equal(runtime.status, 503);
  assert.equal(
    runtime.message,
    "YouTube challenge processing failed on this server.",
  );
});
