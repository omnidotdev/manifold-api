import { readFileSync } from "node:fs";

import describeError from "lib/logging/describeError";
import namedError from "lib/logging/namedError";

/**
 * @file Resolve the images the Fractal cluster is using right now, so tag
 * retention never deletes one a pod could need to pull again.
 *
 * Two sources:
 * - FractalServices: the deployed image plus every rollback candidate in its
 *   deployment history (the 2026-09-19 vortex-worker incident: a rollback
 *   digest had been pruned, so the rolled-to pod hit ErrImagePull), and every
 *   image a build arg names, since a Dockerfile can build `FROM` another
 *   Fractal image passed in as an arg (the 2026-12-02 resonance-worker
 *   incident: the engine image its build copies from was pruned, so the worker
 *   could no longer build). A build-time image is in use for as long as a
 *   service builds from it, even though no pod runs it
 * - every pod template and pod in the cluster: Deployments, their
 *   ReplicaSets (old revisions are rollback targets), StatefulSets,
 *   DaemonSets, Jobs, CronJobs, and the pods themselves (with the digest each
 *   is actually running). Workloads the operator does not manage, such as the
 *   Pulumi-managed edge and operator, name their image by TAG, so their tags
 *   are protected by name (the 2026-12-01 incident: the edge's tag was pruned,
 *   and an edge pod moved to a new node sat in ImagePullBackOff)
 */

const K8S_API = "https://kubernetes.default.svc";
const SA_DIR = "/var/run/secrets/kubernetes.io/serviceaccount";

/** Cluster-wide list endpoints whose items carry pod specs */
const WORKLOAD_PATHS = [
  "/apis/apps/v1/deployments",
  "/apis/apps/v1/replicasets",
  "/apis/apps/v1/statefulsets",
  "/apis/apps/v1/daemonsets",
  "/apis/batch/v1/jobs",
  "/apis/batch/v1/cronjobs",
  "/api/v1/pods",
];
const FRACTALSERVICES_PATH = "/apis/fractal.omni.dev/v1alpha1/fractalservices";

/** Images in use: by manifest digest, and by `<repository path>:<tag>` */
interface InUseImages {
  digests: Set<string>;
  tagRefs: Set<string>;
}

const readServiceAccountFile = (file: string): string | null => {
  try {
    return readFileSync(`${SA_DIR}/${file}`, "utf8");
  } catch {
    return null;
  }
};

/**
 * Extract the `sha256:...` manifest digest from an image ref, or `null` for a
 * bare tag ref (`repo:tag`). Fractal pins deploys by digest, so deployed images
 * carry a `@sha256:` suffix.
 */
export const digestFromImageRef = (image: unknown): string | null => {
  if (typeof image !== "string") return null;
  const at = image.indexOf("@");
  if (at === -1) return null;
  const digest = image.slice(at + 1);
  return digest.startsWith("sha256:") ? digest : null;
};

/**
 * The `<repository path>:<tag>` an image ref names, without its registry host,
 * or `null` for a digest ref or a ref with no tag. The first path segment is a
 * host when it carries a `.` or `:` or is `localhost` (the image reference
 * grammar), so `10.0.1.10:30501/omni/fractal-edge:abc` gives
 * `omni/fractal-edge:abc`, matching any of the registry's host aliases
 */
export const tagRefFromImageRef = (image: unknown): string | null => {
  if (typeof image !== "string" || image.includes("@")) return null;
  const segments = image.split("/");
  const first = segments[0] ?? "";
  const hasHost =
    segments.length > 1 &&
    (first.includes(".") || first.includes(":") || first === "localhost");
  const path = (hasHost ? segments.slice(1) : segments).join("/");
  const colon = path.lastIndexOf(":");
  if (colon <= 0 || colon === path.length - 1) return null;
  return path;
};

type Container = { image?: unknown };
type PodSpec = {
  containers?: Container[];
  initContainers?: Container[];
  ephemeralContainers?: Container[];
};
type ContainerStatus = { image?: unknown; imageID?: unknown };
type WorkloadItem = {
  spec?: PodSpec & {
    template?: { spec?: PodSpec };
    jobTemplate?: { spec?: { template?: { spec?: PodSpec } } };
  };
  status?: {
    containerStatuses?: ContainerStatus[];
    initContainerStatuses?: ContainerStatus[];
  };
};

/**
 * Every image ref a list of workload items names: pod templates (Deployment,
 * ReplicaSet, StatefulSet, DaemonSet, Job), CronJob job templates, and pod
 * specs plus the image and digest each pod's containers are running. Pure
 */
export const imageRefsFromWorkloads = (items: WorkloadItem[]): string[] => {
  const refs: unknown[] = [];
  const fromSpec = (spec: PodSpec | undefined) => {
    for (const list of [
      spec?.containers,
      spec?.initContainers,
      spec?.ephemeralContainers,
    ]) {
      for (const container of list ?? []) refs.push(container.image);
    }
  };
  for (const item of items) {
    fromSpec(item.spec);
    fromSpec(item.spec?.template?.spec);
    fromSpec(item.spec?.jobTemplate?.spec?.template?.spec);
    for (const status of [
      ...(item.status?.containerStatuses ?? []),
      ...(item.status?.initContainerStatuses ?? []),
    ]) {
      refs.push(status.image, status.imageID);
    }
  }
  return refs.filter((ref): ref is string => typeof ref === "string");
};

/** Sort image refs into digests and tag refs. Pure */
export const classifyImageRefs = (refs: Iterable<string>): InUseImages => {
  const digests = new Set<string>();
  const tagRefs = new Set<string>();
  for (const ref of refs) {
    const digest = digestFromImageRef(ref);
    if (digest) digests.add(digest);
    const tagRef = tagRefFromImageRef(ref);
    if (tagRef) tagRefs.add(tagRef);
  }
  return { digests, tagRefs };
};

type FractalServiceItem = {
  spec?: { build?: { args?: Record<string, unknown> } };
  status?: {
    currentImage?: unknown;
    deploymentHistory?: { image?: unknown }[];
  };
};

/**
 * Every image ref a list of FractalServices names: the deployed image, each
 * rollback candidate, and each build arg value. Build args also carry plain
 * config (URLs, flags), which never parse as a registry ref and so protect
 * nothing; a value that does look like one is kept, since over-protecting a
 * tag only delays its pruning, while missing one breaks a build. Pure
 */
export const imageRefsFromFractalServices = (
  items: FractalServiceItem[],
): string[] => {
  const refs: unknown[] = [];
  for (const item of items) {
    refs.push(item.status?.currentImage);
    for (const entry of item.status?.deploymentHistory ?? []) {
      refs.push(entry.image);
    }
    refs.push(...Object.values(item.spec?.build?.args ?? {}));
  }
  return refs.filter((ref): ref is string => typeof ref === "string");
};

/**
 * Images in use anywhere in the cluster, read through the in-cluster
 * Kubernetes API with the pod's ServiceAccount.
 *
 * Returns `null` on ANY failure of ANY source (missing in-cluster
 * credentials, RBAC denied, API error, timeout) so the caller FAILS SAFE and
 * skips pruning rather than pruning blind: protection must never degrade into
 * deletion on a read error.
 */
export const getInUseImages = async (): Promise<InUseImages | null> => {
  const token = readServiceAccountFile("token");
  const ca = readServiceAccountFile("ca.crt");
  if (!token || !ca) return null;

  // Paged, so a cluster-wide pod list never arrives as one huge response. Any
  // non-OK page (an expired continue token is a 410) throws, and the caller
  // fails safe
  const list = async <T>(path: string): Promise<T[]> => {
    const items: T[] = [];
    let cont = "";
    do {
      const query = `?limit=500${cont ? `&continue=${encodeURIComponent(cont)}` : ""}`;
      const response = await fetch(`${K8S_API}${path}${query}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(30_000),
        // Bun reads `tls` to trust the in-cluster CA for this request
        tls: { ca },
      } as RequestInit & { tls: { ca: string } });
      if (!response.ok) {
        console.warn(`[retention] listing ${path}: HTTP ${response.status}`);
        throw namedError(
          "ListingFailed",
          `${path}: HTTP ${response.status}`,
          response.status,
        );
      }
      const body = (await response.json()) as {
        items?: T[];
        metadata?: { continue?: string };
      };
      items.push(...(body.items ?? []));
      cont = body.metadata?.continue ?? "";
    } while (cont);
    return items;
  };

  try {
    const refs = imageRefsFromFractalServices(
      await list<FractalServiceItem>(FRACTALSERVICES_PATH),
    );
    for (const path of WORKLOAD_PATHS) {
      refs.push(...imageRefsFromWorkloads(await list<WorkloadItem>(path)));
    }
    return classifyImageRefs(refs);
  } catch (err) {
    console.warn(
      "[retention] could not list in-use images:",
      describeError(err),
    );
    return null;
  }
};

/**
 * Whether a tag may not be pruned: its image digest is in use, or a workload
 * names this exact `<namespace>/<repository>:<tag>`. Pure
 */
export const isTagInUse = (
  tag: { digest: string; namespace: string; repository: string; name: string },
  inUse: InUseImages,
): boolean =>
  inUse.digests.has(tag.digest) ||
  inUse.tagRefs.has(`${tag.namespace}/${tag.repository}:${tag.name}`) ||
  // A single-segment push (`host/kiln:abc`) is stored under the `library`
  // namespace, but workloads name it without one
  (tag.namespace === "library" &&
    inUse.tagRefs.has(`${tag.repository}:${tag.name}`));
