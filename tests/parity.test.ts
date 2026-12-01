import { expect, test } from "bun:test";
import { verifyInstallation } from "../scripts/check-install.ts";

test("Installed provider resolves portable assets and preserves guarded streaming", async () => {
  const proof = await verifyInstallation();
  expect(proof.providerSelected).toEqual({ provider: "opencode-free", id: "deepseek-v4.1-flash-free" });
  expect(proof.freeModels).toContain("mimo-v2.6-flash-free");
  expect(proof.googleOAuthRegistered).toBe(true);
  expect(proof.installedStreamingVerified).toBe(true);
  expect(proof.authenticatedModelRequestSent).toBe(false);
}, 75_000);
