import { describe, expect, test } from "bun:test";

import {
  classifyImageRefs,
  digestFromImageRef,
  imageRefsFromFractalServices,
  imageRefsFromWorkloads,
  isTagInUse,
  tagRefFromImageRef,
} from "lib/jobs/deployedDigests";

describe("digestFromImageRef", () => {
  test("extracts the sha256 digest from a digest-pinned ref", () => {
    expect(
      digestFromImageRef("10.0.1.10:30501/omni/vortex-worker@sha256:abc123"),
    ).toBe("sha256:abc123");
  });

  test("returns null for a bare tag ref (host port must not confuse it)", () => {
    expect(
      digestFromImageRef("10.0.1.10:30501/omni/vortex-worker:1607d13"),
    ).toBeNull();
  });

  test("returns null for a non-string or non-sha256 reference", () => {
    expect(digestFromImageRef(undefined)).toBeNull();
    expect(digestFromImageRef(123)).toBeNull();
    expect(digestFromImageRef("repo@md5:xyz")).toBeNull();
  });
});

describe("tagRefFromImageRef", () => {
  test("drops the registry host, whichever alias the workload uses", () => {
    expect(
      tagRefFromImageRef("10.0.1.10:30501/omni/fractal-edge:b11a5c0"),
    ).toBe("omni/fractal-edge:b11a5c0");
    expect(
      tagRefFromImageRef(
        "manifold-api.fractal-manifold.svc.cluster.local:4000/omni/fractal-edge:b11a5c0",
      ),
    ).toBe("omni/fractal-edge:b11a5c0");
  });

  test("keeps a host-less path whole", () => {
    expect(tagRefFromImageRef("omni/kiln:latest")).toBe("omni/kiln:latest");
  });

  test("returns null for a digest ref or a ref with no tag", () => {
    expect(tagRefFromImageRef("10.0.1.10:30501/omni/x@sha256:abc")).toBeNull();
    expect(tagRefFromImageRef("10.0.1.10:30501/omni/x")).toBeNull();
    expect(tagRefFromImageRef(undefined)).toBeNull();
  });
});

describe("imageRefsFromWorkloads", () => {
  test("reads pod templates, cron job templates, pod specs and running digests", () => {
    const refs = imageRefsFromWorkloads([
      // Deployment or ReplicaSet (Pulumi-managed, by tag)
      {
        spec: {
          template: {
            spec: {
              containers: [{ image: "10.0.1.10:30501/omni/fractal-edge:aaa" }],
              initContainers: [{ image: "10.0.1.10:30501/omni/init:bbb" }],
            },
          },
        },
      },
      // CronJob
      {
        spec: {
          jobTemplate: {
            spec: {
              template: {
                spec: { containers: [{ image: "10.0.1.10:30501/omni/cron:ccc" }] },
              },
            },
          },
        },
      },
      // Pod, with the digest it is running
      {
        spec: { containers: [{ image: "10.0.1.10:30501/omni/app:ddd" }] },
        status: {
          containerStatuses: [
            {
              image: "10.0.1.10:30501/omni/app:ddd",
              imageID: "10.0.1.10:30501/omni/app@sha256:fff",
            },
          ],
        },
      },
    ]);
    const inUse = classifyImageRefs(refs);
    expect([...inUse.tagRefs].sort()).toEqual([
      "omni/app:ddd",
      "omni/cron:ccc",
      "omni/fractal-edge:aaa",
      "omni/init:bbb",
    ]);
    expect([...inUse.digests]).toEqual(["sha256:fff"]);
  });
});

describe("imageRefsFromFractalServices", () => {
  test("reads the deployed image, rollback history and build arg images", () => {
    const refs = imageRefsFromFractalServices([
      {
        status: {
          currentImage: "10.0.1.10:30501/omni/resonance-cli@sha256:cli",
          deploymentHistory: [{ image: "10.0.1.10:30501/omni/app@sha256:old" }],
        },
      },
      // a build that copies FROM another Fractal image passed as a build arg,
      // which no pod runs, by digest and by tag
      {
        spec: {
          build: {
            args: {
              CLI_IMAGE:
                "manifold-api.fractal-manifold.svc.cluster.local:4000/omni/resonance-cli@sha256:pinned",
              BASE_IMAGE: "10.0.1.10:30501/omni/base:abc123",
              VITE_BASE_URL: "https://example.com",
              FORCE_REBUILD: "1775939128",
            },
          },
        },
      },
      {},
    ]);
    const inUse = classifyImageRefs(refs);
    expect([...inUse.digests].sort()).toEqual([
      "sha256:cli",
      "sha256:old",
      "sha256:pinned",
    ]);
    // plain config values in build args never parse as an image ref
    expect([...inUse.tagRefs]).toEqual(["omni/base:abc123"]);
  });

  test("protects a build-time image no pod runs", () => {
    const inUse = classifyImageRefs(
      imageRefsFromFractalServices([
        {
          spec: {
            build: {
              args: {
                CLI_IMAGE: "10.0.1.10:30501/omni/resonance-cli@sha256:pinned",
              },
            },
          },
        },
      ]),
    );
    expect(
      isTagInUse(
        {
          digest: "sha256:pinned",
          namespace: "omni",
          repository: "resonance-cli",
          name: "c0ffee",
        },
        inUse,
      ),
    ).toBe(true);
  });
});

describe("isTagInUse", () => {
  const inUse = classifyImageRefs([
    "10.0.1.10:30501/omni/fractal-edge:b11a5c0",
    "10.0.1.10:30501/fractal-acme/web@sha256:live",
  ]);
  const tag = (over: Partial<Parameters<typeof isTagInUse>[0]>) => ({
    digest: "sha256:other",
    namespace: "omni",
    repository: "fractal-edge",
    name: "old",
    ...over,
  });

  test("protects a tag a workload names by tag", () => {
    expect(isTagInUse(tag({ name: "b11a5c0" }), inUse)).toBe(true);
  });

  test("protects any tag of an in-use digest", () => {
    expect(
      isTagInUse(
        tag({ namespace: "fractal-acme", repository: "web", digest: "sha256:live" }),
        inUse,
      ),
    ).toBe(true);
  });

  test("matches a single-segment image stored under library/", () => {
    const kiln = classifyImageRefs(["10.0.1.10:30501/kiln:abc"]);
    expect(
      isTagInUse(
        { digest: "sha256:x", namespace: "library", repository: "kiln", name: "abc" },
        kiln,
      ),
    ).toBe(true);
  });

  test("leaves an unreferenced tag prunable", () => {
    expect(isTagInUse(tag({}), inUse)).toBe(false);
    // same tag name in another repository is not protected
    expect(
      isTagInUse(tag({ repository: "fractal-operator", name: "b11a5c0" }), inUse),
    ).toBe(false);
  });
});
