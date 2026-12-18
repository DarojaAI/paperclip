import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn: vi.fn(),
}));

import {
  createSshCommandManagedRuntimeRunner,
  syncDirectoryFromSsh,
  syncDirectoryToSsh,
} from "./ssh.js";

const roots: string[] = [];

afterEach(async () => {
  vi.resetAllMocks();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function stubChild() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const kill = vi.fn();
  const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr, kill });
  return { child, stdin, stdout, kill };
}

function epipe() {
  return Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
}

const spec = {
  host: "fixture.invalid",
  username: "fixture",
  port: 22,
  remoteCwd: "/remote",
  remoteWorkspacePath: "/remote",
  privateKey: null,
  knownHosts: null,
  strictHostKeyChecking: false,
} as const;

describe("SSH pipe destination errors", () => {
  it("rejects instead of crashing when ssh.stdin fails during an archive upload", async () => {
    const error = epipe();
    const tar = stubChild();
    const ssh = stubChild();
    vi.mocked(spawn).mockImplementation((file) => {
      if (file === "tar") {
        setImmediate(() => tar.stdout.write("archive-bytes"));
        return tar.child as unknown as ReturnType<typeof spawn>;
      }
      setImmediate(() => ssh.stdin.destroy(error));
      return ssh.child as unknown as ReturnType<typeof spawn>;
    });

    await expect(syncDirectoryToSsh({
      spec,
      localDir: "/local",
      remoteDir: "/remote",
    })).rejects.toBe(error);
    expect(tar.kill).toHaveBeenCalledWith("SIGTERM");
    expect(ssh.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("rejects instead of crashing when tar.stdin fails during an archive restore", async () => {
    const error = epipe();
    const ssh = stubChild();
    const tar = stubChild();
    vi.mocked(spawn).mockImplementation((file) => {
      if (file === "ssh") {
        setImmediate(() => ssh.stdout.write("archive-bytes"));
        return ssh.child as unknown as ReturnType<typeof spawn>;
      }
      setImmediate(() => tar.stdin.destroy(error));
      return tar.child as unknown as ReturnType<typeof spawn>;
    });

    await expect(syncDirectoryFromSsh({
      spec,
      remoteDir: "/remote",
      localDir: "/local",
    })).rejects.toBe(error);
    expect(ssh.kill).toHaveBeenCalledWith("SIGTERM");
    expect(tar.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("rejects instead of crashing when ssh.stdin fails during a file upload", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ssh-pipe-error-"));
    roots.push(root);
    const sourcePath = path.join(root, "source.pcws");
    await writeFile(sourcePath, "archive-bytes");

    const error = epipe();
    const ssh = stubChild();
    vi.mocked(spawn).mockImplementation(() => {
      setImmediate(() => ssh.stdin.destroy(error));
      return ssh.child as unknown as ReturnType<typeof spawn>;
    });
    const runner = createSshCommandManagedRuntimeRunner({ fileSync: true, spec });

    await expect(runner.syncIn!([{
      operationId: "upload",
      files: [{ kind: "file", sourcePath, targetPath: "/remote/source.pcws" }],
    }])).rejects.toBe(error);
    expect(ssh.kill).toHaveBeenCalledWith("SIGTERM");
  });
});
