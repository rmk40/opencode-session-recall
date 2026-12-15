import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  findMissingProvenance,
  findUnpublishedBaseline,
  hasProvenance,
  parseBaseline,
  type Packument,
} from "../scripts/check-provenance.mjs";

const SCRIPT = fileURLToPath(new URL("../scripts/check-provenance.mjs", import.meta.url));
// Replaces fetch in the script's process; see the file for its variables.
const REGISTRY_STUB = new URL("./fixtures/registry-stub.mjs", import.meta.url).href;
const scratch = mkdtempSync(join(tmpdir(), "check-provenance-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const attested = {
  dist: {
    attestations: {
      url: "https://registry.npmjs.org/-/npm/v1/attestations/pkg@1.1.0",
      provenance: { predicateType: "https://slsa.dev/provenance/v1" },
    },
  },
};
const unattested = { dist: { tarball: "https://example.test/pkg.tgz" } };

function expectPrefix(text: string | undefined, prefix: string): void {
  expect(text?.slice(0, prefix.length)).toBe(prefix);
}

describe("parseBaseline", () => {
  it("maps each version to its reason and its line, skipping comments and blank lines", () => {
    const { baseline, lines, errors } = parseBaseline(
      "# header\r\n\r\n1.0.0   published before   trusted publishing # 2025\r\n1.0.1 also early\r\n",
    );
    expect(errors).toEqual([]);
    expect([...baseline]).toEqual([
      ["1.0.0", "published before trusted publishing"],
      ["1.0.1", "also early"],
    ]);
    expect([...lines]).toEqual([
      ["1.0.0", 3],
      ["1.0.1", 4],
    ]);
  });

  it("reports a version without a reason by its line and leaves it out", () => {
    const { baseline, lines, errors } = parseBaseline(
      "# header\n1.0.0 # reason to come\n1.0.1 also early\n",
    );
    expect(errors).toEqual(['line 2: "1.0.0" needs a reason after the version']);
    expect([...baseline.keys()]).toEqual(["1.0.1"]);
    expect([...lines]).toEqual([["1.0.1", 3]]);
  });

  // A line ends only at CR, LF or CRLF, so these stay inside one.
  it("skips a comment past a line or paragraph separator in it", () => {
    const { baseline, lines, errors } = parseBaseline(
      "# header\u2028still the header\n1.0.0 published early # see\u2028below\n1.0.1 also early #\u2029x\n",
    );
    expect(errors).toEqual([]);
    expect([...baseline]).toEqual([
      ["1.0.0", "published early"],
      ["1.0.1", "also early"],
    ]);
    expect([...lines]).toEqual([
      ["1.0.0", 2],
      ["1.0.1", 3],
    ]);
  });

  it("reads a file with CR line endings, numbering its lines as an editor does", () => {
    const { baseline, lines, errors } = parseBaseline(
      "# header\r1.0.0 published early # 2025\r\r1.0.1\r1.0.2 also early\r",
    );
    expect(errors).toEqual(['line 4: "1.0.1" needs a reason after the version']);
    expect([...baseline]).toEqual([
      ["1.0.0", "published early"],
      ["1.0.2", "also early"],
    ]);
    expect([...lines]).toEqual([
      ["1.0.0", 2],
      ["1.0.2", 5],
    ]);
  });
});

describe("hasProvenance", () => {
  function withAttestations(attestations: unknown) {
    return { dist: { attestations } };
  }

  it.each<[string, unknown, boolean]>([
    ["SLSA provenance v1", attested, true],
    [
      "SLSA provenance v0.2",
      withAttestations({ provenance: { predicateType: "https://slsa.dev/provenance/v0.2" } }),
      true,
    ],
    [
      "another predicate type",
      withAttestations({ provenance: { predicateType: "https://in-toto.io/Statement/v1" } }),
      false,
    ],
    [
      "the SLSA URL over http",
      withAttestations({ provenance: { predicateType: "http://slsa.dev/provenance/v1" } }),
      false,
    ],
    [
      "a predicate type that is not a string",
      withAttestations({ provenance: { predicateType: 1 } }),
      false,
    ],
    [
      "attestations without provenance",
      withAttestations({ url: "https://registry.npmjs.org/-/npm/v1/attestations/pkg@1.1.0" }),
      false,
    ],
    ["no attestations", unattested, false],
    ["a null manifest", null, false],
  ])("for %s is %s", (_name, manifest, expected) => {
    expect(hasProvenance(manifest)).toBe(expected);
  });
});

describe("findMissingProvenance", () => {
  it("lists each version with no attestation that the baseline does not list", () => {
    const packument: Packument = {
      versions: {
        "1.0.0": unattested,
        "1.1.0": attested,
        "1.2.0": unattested,
        "1.3.0": {},
        "1.4.0": null,
      },
    };
    const baseline = new Map([["1.0.0", "published before trusted publishing"]]);
    expect(findMissingProvenance(packument, baseline)).toEqual(["1.2.0", "1.3.0", "1.4.0"]);
  });

  it("lists nothing for a package document without versions", () => {
    expect(findMissingProvenance({}, new Map())).toEqual([]);
  });
});

describe("findUnpublishedBaseline", () => {
  it("lists the baseline versions the registry does not have", () => {
    const packument: Packument = { versions: { "1.0.0": unattested, "1.1.0": attested } };
    const baseline = new Map([
      ["0.9.0", "never published"],
      ["1.0.0", "published before trusted publishing"],
      // Inherited by every object, but not a published version.
      ["toString", "not a version"],
    ]);
    expect(findUnpublishedBaseline(packument, baseline)).toEqual(["0.9.0", "toString"]);
  });
});

describe("check-provenance.mjs CLI", () => {
  const NAME = "pkg-under-test";
  let dirCount = 0;

  interface RunOptions {
    /** Files to write, by path relative to the working directory. */
    files?: Record<string, string>;
    /** Directories to create, by path relative to the working directory. */
    directories?: readonly string[];
    registryStatus?: number;
    /** The registry's answer, sent as JSON unless registryText is given. */
    registryBody?: unknown;
    /** The registry's answer as raw text. */
    registryText?: string;
    /** Makes the request fail with this message, as a network error does. */
    networkError?: string;
  }

  // Runs the script under Node in a fresh directory, with fetch replaced by
  // the registry stub.
  function run(
    args: readonly string[],
    {
      files = {},
      directories = [],
      registryStatus = 200,
      registryBody = { versions: {} },
      registryText = JSON.stringify(registryBody),
      networkError,
    }: RunOptions = {},
  ) {
    dirCount += 1;
    const cwd = join(scratch, `project-${dirCount}`);
    mkdirSync(cwd);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      writeFileSync(join(cwd, path), text);
    }
    for (const path of directories) mkdirSync(join(cwd, path), { recursive: true });
    const log = join(cwd, "registry-requests.log");
    const env: Record<string, string | undefined> = {
      ...process.env,
      REGISTRY_STUB_STATUS: String(registryStatus),
      REGISTRY_STUB_BODY: registryText,
      REGISTRY_STUB_LOG: log,
      REGISTRY_STUB_ERROR: networkError,
    };
    if (networkError === undefined) delete env.REGISTRY_STUB_ERROR;
    const result = spawnSync(process.execPath, ["--import", REGISTRY_STUB, SCRIPT, ...args], {
      cwd,
      encoding: "utf8",
      env,
    });
    let requests: string[] = [];
    try {
      requests = readFileSync(log, "utf8").trimEnd().split("\n");
    } catch {
      // The script made no request.
    }
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      requests,
    };
  }

  function annotations(stdout: string): string[] {
    return stdout.split("\n").filter((line) => line.startsWith("::"));
  }

  const BASELINE = {
    ".github/provenance-baseline.txt": "# header\n1.0.0 published before trusted publishing\n",
  };

  it("passes when every published version has provenance or a baseline line", () => {
    const result = run([NAME], {
      files: BASELINE,
      registryBody: { versions: { "1.0.0": unattested, "1.1.0": attested } },
    });
    expect(result.status).toBe(0);
    expect(result.requests).toEqual(["https://registry.npmjs.org/pkg-under-test"]);
    expect(result.stdout).toContain(
      "Checked 2 published versions of pkg-under-test; 1 listed in the baseline.",
    );
    expect(annotations(result.stdout)).toEqual([]);
  });

  it("fails and names each version without provenance that the baseline does not list", () => {
    const result = run([NAME], {
      files: BASELINE,
      registryBody: {
        versions: {
          "1.0.0": unattested,
          "1.1.0": attested,
          "1.2.0": unattested,
          "1.3.0": unattested,
        },
      },
    });
    expect(result.status).toBe(1);
    expect(annotations(result.stdout)).toEqual([
      "::error title=Missing provenance::pkg-under-test@1.2.0 has no provenance attestation",
      "::error title=Missing provenance::pkg-under-test@1.3.0 has no provenance attestation",
    ]);
  });

  describe("a baseline line for a version the registry does not have", () => {
    const STALE_BASELINE = {
      ".github/provenance-baseline.txt":
        "# header\n1.0.0 published before trusted publishing\n0.9.0 never published\n",
    };
    const WARNING =
      "::warning title=Stale provenance baseline::.github/provenance-baseline.txt line 3: pkg-under-test@0.9.0 is not published; remove the line.";

    it("is a warning with its line when every version passes", () => {
      const result = run([NAME], {
        files: STALE_BASELINE,
        registryBody: { versions: { "1.0.0": unattested, "1.1.0": attested } },
      });
      expect(result.status).toBe(0);
      expect(annotations(result.stdout)).toEqual([WARNING]);
    });

    it("is a warning beside the errors for missing provenance", () => {
      const result = run([NAME], {
        files: STALE_BASELINE,
        registryBody: { versions: { "1.0.0": unattested, "1.2.0": unattested } },
      });
      expect(result.status).toBe(1);
      expect(annotations(result.stdout)).toEqual([
        WARNING,
        "::error title=Missing provenance::pkg-under-test@1.2.0 has no provenance attestation",
      ]);
    });

    it("is a warning for every line when the registry does not have the package", () => {
      const result = run([NAME], { files: STALE_BASELINE, registryStatus: 404 });
      expect(result.status).toBe(0);
      expect(annotations(result.stdout)).toEqual([
        "::warning title=Stale provenance baseline::.github/provenance-baseline.txt line 2: pkg-under-test@1.0.0 is not published; remove the line.",
        WARNING,
      ]);
    });
  });

  it("escapes a line break in a version the registry lists", () => {
    const result = run([NAME], {
      registryBody: { versions: { "1.0.0\n::error::injected": unattested } },
    });
    expect(result.status).toBe(1);
    expect(annotations(result.stdout)).toEqual([
      "::error title=Missing provenance::pkg-under-test@1.0.0%0A::error::injected has no provenance attestation",
    ]);
  });

  it("writes a version the registry lists without a control character or line separator", () => {
    const result = run([NAME], {
      registryBody: { versions: { "1.0.0\u2028\u001b[2Jx": unattested } },
    });
    expect(result.status).toBe(1);
    expect(annotations(result.stdout)).toEqual([
      "::error title=Missing provenance::pkg-under-test@1.0.0 [2Jx has no provenance attestation",
    ]);
  });

  it("treats a missing baseline file as an empty one", () => {
    const result = run([NAME], { registryBody: { versions: { "1.0.0": unattested } } });
    expect(result.status).toBe(1);
    expect(annotations(result.stdout)).toEqual([
      "::error title=Missing provenance::pkg-under-test@1.0.0 has no provenance attestation",
    ]);
  });

  it("fails on an invalid baseline line before querying the registry", () => {
    const result = run([NAME], { files: { ".github/provenance-baseline.txt": "1.0.0\n" } });
    expect(result.status).toBe(1);
    expect(annotations(result.stdout)).toEqual([
      '::error title=Invalid provenance baseline::.github/provenance-baseline.txt line 1: "1.0.0" needs a reason after the version',
    ]);
    expect(result.requests).toEqual([]);
  });

  it("checks the package and baseline named as arguments, encoding a scoped name", () => {
    const result = run(["@scope/other", "exempt.txt"], {
      files: { "exempt.txt": "2.0.0 published by hand\n" },
      registryBody: { versions: { "2.0.0": unattested } },
    });
    expect(result.status).toBe(0);
    expect(result.requests).toEqual(["https://registry.npmjs.org/@scope%2Fother"]);
  });

  it("passes a package the registry does not have", () => {
    const result = run([NAME], { registryStatus: 404 });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("pkg-under-test is not published; nothing to check.");
  });

  describe("when the check cannot run", () => {
    const REQUEST_URL = "https://registry.npmjs.org/pkg-under-test";
    const COULD_NOT_RUN = "::error title=Provenance check could not run::";

    function couldNotRun(stdout: string): string[] {
      return stdout
        .split("\n")
        .filter((line) => line.startsWith(COULD_NOT_RUN))
        .map((line) => line.slice(COULD_NOT_RUN.length));
    }

    it("exits 2 with an annotation when the registry answers with an error", () => {
      const result = run([NAME], { registryStatus: 503 });
      expect(result.status).toBe(2);
      expect(couldNotRun(result.stdout)).toEqual([`GET ${REQUEST_URL} returned HTTP 503`]);
    });

    it("exits 2 with an annotation when the registry cannot be reached", () => {
      const result = run([NAME], { networkError: "connect ECONNREFUSED" });
      expect(result.status).toBe(2);
      expect(couldNotRun(result.stdout)).toEqual([
        `GET ${REQUEST_URL} failed: connect ECONNREFUSED`,
      ]);
    });

    it("exits 2 with an annotation when the registry's answer is not JSON", () => {
      const result = run([NAME], { registryText: "<html>Bad gateway</html>" });
      expect(result.status).toBe(2);
      const messages = couldNotRun(result.stdout);
      expect(messages).toHaveLength(1);
      expectPrefix(messages[0], `GET ${REQUEST_URL} returned a body that is not JSON: `);
    });

    it.each([
      ["JSON null", "null"],
      ["a JSON string", '"ok"'],
      ["a JSON array", "[]"],
    ])("exits 2 with an annotation when the registry's answer is %s", (_name, registryText) => {
      const result = run([NAME], { registryText });
      expect(result.status).toBe(2);
      expect(couldNotRun(result.stdout)).toEqual([
        `GET ${REQUEST_URL} returned JSON that is not a package document`,
      ]);
    });

    it.each<[string, unknown]>([
      ["no versions", { name: "pkg-under-test" }],
      ["versions as an array", { versions: [] }],
      ["versions as null", { versions: null }],
    ])("exits 2 with an annotation when the package document has %s", (_name, registryBody) => {
      const result = run([NAME], { registryBody });
      expect(result.status).toBe(2);
      expect(couldNotRun(result.stdout)).toEqual([
        `GET ${REQUEST_URL} returned a package document without a versions object`,
      ]);
    });

    it("puts the error message on one line", () => {
      const result = run([NAME], {
        networkError: "connect failed\n::error::injected\u2028\u001b[31mred",
      });
      expect(result.status).toBe(2);
      expect(annotations(result.stdout)).toEqual([
        `${COULD_NOT_RUN}GET ${REQUEST_URL} failed: connect failed ::error::injected [31mred`,
      ]);
    });

    it.each([
      ["uppercase letters", "Pkg-Under-Test"],
      ["a space", "pkg under test"],
      ["a leading dot", ".pkg"],
      ["a path", "../x"],
      ["a query string", "pkg?write=true"],
      ["a scope with an empty name", "@scope/"],
      ["two slashes", "@scope/a/b"],
    ])("exits 2 without querying the registry for a name with %s", (_what, name) => {
      const result = run([name]);
      expect(result.status).toBe(2);
      expect(couldNotRun(result.stdout)).toEqual([
        `${JSON.stringify(name)} is not a valid npm package name`,
      ]);
      expect(result.requests).toEqual([]);
    });

    it("exits 2 without querying the registry when the baseline file cannot be read", () => {
      const result = run([NAME], { directories: [".github/provenance-baseline.txt"] });
      expect(result.status).toBe(2);
      const messages = couldNotRun(result.stdout);
      expect(messages).toHaveLength(1);
      expectPrefix(messages[0], "cannot read .github/provenance-baseline.txt: ");
      expect(result.requests).toEqual([]);
    });
  });

  // A package.json that names a valid package is beside the script, so a
  // fallback to it would query the registry.
  it.each<[string, string[]]>([
    ["no arguments", []],
    ["an empty name", [""]],
    ["an empty name and a baseline file", ["", "exempt.txt"]],
  ])("exits 2 with usage, without querying the registry, given %s", (_what, args) => {
    const result = run(args, {
      files: {
        "package.json": JSON.stringify({ name: NAME }),
        "exempt.txt": "1.0.0 published by hand\n",
      },
      registryBody: { versions: { "1.0.0": unattested } },
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(
      "usage: node scripts/check-provenance.mjs <package-name> [<baseline-file>]",
    );
    expect(result.stdout).toBe("");
    expect(result.requests).toEqual([]);
  });
});
