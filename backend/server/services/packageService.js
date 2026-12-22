import { ScanError } from './scanError.js';
import { assetStatus, calculateRiskScore } from './riskScore.js';

const OSV_API = 'https://api.osv.dev/v1/querybatch';
const MAX_PACKAGES = 500;
const MAX_MANIFEST_BYTES = 1_000_000;
const DAY_MS = 86_400_000;
const RECENT_WINDOW_MS = 7 * DAY_MS;
const VERSION_SPIKE_WINDOW_MS = DAY_MS;
const VERSION_SPIKE_THRESHOLD = 5;

function normalizeEcosystem(ecosystem) {
  if (typeof ecosystem !== 'string') return null;
  const normalized = ecosystem.trim().toLowerCase();
  if (normalized === 'npm') return 'npm';
  if (normalized === 'pypi') return 'PyPI';
  return null;
}

function isValidPackageName(name, ecosystem) {
  if (typeof name !== 'string' || name.length > 214) return false;
  if (ecosystem === 'npm') return /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(name);
  return /^[a-z0-9][a-z0-9._-]*$/i.test(name);
}

function parseManifest(manifest, ecosystem = 'npm') {
  let data = manifest;
  if (typeof data === 'string') {
    if (Buffer.byteLength(data, 'utf8') > MAX_MANIFEST_BYTES) {
      throw new ScanError('Manifest must be at most 1 MB', 413);
    }
    try {
      data = JSON.parse(data);
    } catch {
      throw new ScanError('Manifest must be valid JSON', 400);
    }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new ScanError('Manifest must be a JSON object', 400);
  }

  const packages = [];
  for (const section of ['dependencies', 'devDependencies']) {
    const dependencies = data[section];
    if (dependencies === undefined) continue;
    if (!dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies)) {
      throw new ScanError(`${section} must be an object`, 400);
    }
    for (const [name, version] of Object.entries(dependencies)) {
      if (!isValidPackageName(name, ecosystem)) {
        throw new ScanError(`Dependency "${name}" has an invalid package name`, 400);
      }
      if (typeof version !== 'string' || !version.trim()) {
        throw new ScanError(`Dependency "${name}" must have a non-empty version`, 400);
      }
      packages.push({ ecosystem, name, version: version.trim() });
    }
  }
  if (packages.length === 0) throw new ScanError('Manifest contains no dependencies or devDependencies', 400);
  return packages;
}

function normalizeInput(input) {
  let packages;
  let target;
  if (typeof input === 'string') {
    packages = parseManifest(input);
    target = 'package.json';
  } else if (input && typeof input === 'object' && !Array.isArray(input)) {
    if (Object.hasOwn(input, 'ecosystem') && Object.hasOwn(input, 'name')) {
      const ecosystem = normalizeEcosystem(input.ecosystem);
      if (!ecosystem) throw new ScanError('ecosystem must be npm or PyPI', 400);
      if (!isValidPackageName(input.name, ecosystem) ||
          (input.version !== undefined && input.version !== null && typeof input.version !== 'string')) {
        throw new ScanError('name must be a valid package name and version must be a string when provided', 400);
      }
      const version = typeof input.version === 'string' ? input.version.trim() || null : null;
      packages = [{ ecosystem, name: input.name.trim(), version }];
      target = `${ecosystem}:${input.name.trim()}@${version || 'latest'}`;
    } else {
      const ecosystem = Object.hasOwn(input, 'ecosystem') ? normalizeEcosystem(input.ecosystem) : 'npm';
      if (!ecosystem) throw new ScanError('ecosystem must be npm or PyPI', 400);
      const manifest = input.manifest === undefined ? input : input.manifest;
      packages = parseManifest(manifest, ecosystem);
      target = ecosystem === 'npm' ? 'package.json' : `${ecosystem} manifest`;
    }
  } else {
    throw new ScanError('Package scan input must be a package object or manifest', 400);
  }

  if (packages.length > MAX_PACKAGES) throw new ScanError(`Manifest may contain at most ${MAX_PACKAGES} packages`, 413);
  const uniquePackages = [...new Map(packages.map((pkg) =>
    [`${pkg.ecosystem}\0${pkg.name}\0${pkg.version}`, pkg])).values()];
  if (uniquePackages.length !== packages.length) {
    target += ` (${uniquePackages.length} unique packages)`;
  } else if (uniquePackages.length > 1 || target === 'package.json' || target.endsWith(' manifest')) {
    target += ` (${uniquePackages.length} package${uniquePackages.length === 1 ? '' : 's'})`;
  }
  return { packages: uniquePackages, target };
}

function cvssV3Score(vector) {
  if (typeof vector !== 'string' || !vector.startsWith('CVSS:3')) return NaN;
  const metrics = Object.fromEntries(vector.split('/').slice(1).map((part) => part.split(':')));
  const values = {
    AV: { N: 0.85, A: 0.62, L: 0.55, P: 0.2 },
    AC: { L: 0.77, H: 0.44 },
    UI: { N: 0.85, R: 0.62 },
    C: { H: 0.56, L: 0.22, N: 0 },
    I: { H: 0.56, L: 0.22, N: 0 },
    A: { H: 0.56, L: 0.22, N: 0 },
  };
  const { AV, AC, PR, UI, S, C, I, A } = metrics;
  if (values.AV[AV] === undefined || values.AC[AC] === undefined || values.UI[UI] === undefined ||
      values.C[C] === undefined || values.I[I] === undefined || values.A[A] === undefined ||
      !['U', 'C'].includes(S) || !['N', 'L', 'H'].includes(PR)) return NaN;
  const privilege = S === 'U' ? { N: 0.85, L: 0.62, H: 0.27 } : { N: 0.85, L: 0.68, H: 0.5 };
  const impactSubScore = 1 - (1 - values.C[C]) * (1 - values.I[I]) * (1 - values.A[A]);
  const impact = S === 'U'
    ? 6.42 * impactSubScore
    : 7.52 * (impactSubScore - 0.029) - 3.25 * (impactSubScore - 0.02) ** 15;
  if (impact <= 0) return 0;
  const exploitability = 8.22 * values.AV[AV] * values.AC[AC] * privilege[PR] * values.UI[UI];
  const base = Math.min((S === 'U' ? 1 : 1.08) * (impact + exploitability), 10);
  return Math.ceil(base * 10) / 10;
}

function severityFor(vulnerability) {
  const ids = [vulnerability.id, ...(vulnerability.aliases || [])].filter((id) => typeof id === 'string');
  if (ids.some((id) => /^MAL-/i.test(id))) return 'CRITICAL';

  const explicit = [
    vulnerability.database_specific?.severity,
    vulnerability.ecosystem_specific?.severity,
  ].find((value) => typeof value === 'string');
  const label = explicit?.toUpperCase();
  if (label === 'CRITICAL' || label === 'HIGH' || label === 'MEDIUM' || label === 'MODERATE' || label === 'LOW') {
    return label === 'MODERATE' ? 'MEDIUM' : label;
  }

  const scoreValue = (vulnerability.severity || []).find((item) => item.type?.startsWith('CVSS'))?.score;
  const score = typeof scoreValue === 'number' ? scoreValue : Number.parseFloat(scoreValue);
  const effectiveScore = Number.isFinite(score) ? score : cvssV3Score(scoreValue);
  if (Number.isFinite(effectiveScore)) {
    if (effectiveScore >= 9) return 'CRITICAL';
    if (effectiveScore >= 7) return 'HIGH';
    if (effectiveScore >= 4) return 'MEDIUM';
    return 'LOW';
  }
  return 'MEDIUM';
}

function advisoryFindings(pkg, response) {
  return (response?.vulns || []).map((vulnerability) => {
    const advisory = vulnerability.id || vulnerability.aliases?.[0] || 'OSV advisory';
    const version = pkg.version || 'latest';
    const malicious = [vulnerability.id, ...(vulnerability.aliases || [])]
      .some((id) => typeof id === 'string' && /^MAL-/i.test(id));
    const details = malicious
      ? `${pkg.name}@${version} is listed in ${advisory} as confirmed malware. Remove it and investigate systems where it was installed.`
      : `${pkg.name}@${version} is affected by ${advisory}${vulnerability.summary ? `: ${vulnerability.summary}` : ''}. Upgrade to a fixed version if one is available.`;
    return {
      severity: severityFor(vulnerability),
      title: malicious ? `Known malware: ${pkg.name}` : `Vulnerable dependency: ${pkg.name} (${advisory})`,
      details,
    };
  });
}

function repositoryUrl(metadata, ecosystem, version) {
  if (ecosystem === 'npm') {
    const repository = metadata.versions?.[version]?.repository || metadata.repository;
    return typeof repository === 'string' ? repository : repository?.url;
  }
  const projectUrls = metadata.info?.project_urls || {};
  for (const [label, url] of Object.entries(projectUrls)) {
    if (/source|repository|code|github|gitlab|bitbucket/i.test(label) && typeof url === 'string' && url.trim()) return url;
  }
  return null;
}

function releaseDates(metadata, ecosystem) {
  if (ecosystem === 'npm') {
    return Object.entries(metadata.time || {})
      .filter(([version, value]) => !['created', 'modified'].includes(version) && typeof value === 'string')
      .map(([, value]) => Date.parse(value))
      .filter(Number.isFinite);
  }
  return Object.values(metadata.releases || {})
    .map((release) => Math.max(...release
      .map((file) => Date.parse(file.upload_time_iso || file.upload_time || ''))
      .filter(Number.isFinite)))
    .filter(Number.isFinite);
}

function registryFindings(pkg, metadata, now) {
  const findings = [];
  const dates = releaseDates(metadata, pkg.ecosystem);
  const latestPublish = dates.length ? Math.max(...dates) : NaN;
  if (Number.isFinite(latestPublish) && now - latestPublish >= 0 && now - latestPublish <= RECENT_WINDOW_MS) {
    findings.push({
      severity: 'MEDIUM',
      title: `Recently published package: ${pkg.name}`,
      details: `${pkg.name} has a release published within the last 7 days. Verify the package and release before installing or upgrading.`,
    });
  }
  if (!repositoryUrl(metadata, pkg.ecosystem, pkg.version)) {
    findings.push({
      severity: 'MEDIUM',
      title: `Source repository missing: ${pkg.name}`,
      details: `${pkg.name} does not provide a source repository URL in registry metadata, making its origin harder to verify.`,
    });
  }
  const recentReleaseCount = dates.filter((date) => now - date >= 0 && now - date <= VERSION_SPIKE_WINDOW_MS).length;
  if (recentReleaseCount >= VERSION_SPIKE_THRESHOLD) {
    findings.push({
      severity: 'HIGH',
      title: `Suspicious release spike: ${pkg.name}`,
      details: `${pkg.name} published ${recentReleaseCount} versions within 24 hours. Review the release history and package before use.`,
    });
  }
  return findings;
}

async function fetchJson(url, options, serviceName) {
  let response;
  try {
    response = await fetch(url, options);
  } catch (err) {
    const reason = err.name === 'TimeoutError' || err.name === 'AbortError' ? 'request timed out' : err.message;
    throw new ScanError(`Could not reach ${serviceName} (${reason})`, 502);
  }
  if (!response.ok) {
    throw new ScanError(`${serviceName} returned HTTP ${response.status}`, response.status === 429 ? 429 : 502);
  }
  try {
    return await response.json();
  } catch {
    throw new ScanError(`${serviceName} returned invalid JSON`, 502);
  }
}

function registryUrl(pkg) {
  if (pkg.ecosystem === 'npm') return `https://registry.npmjs.org/${encodeURIComponent(pkg.name)}`;
  return `https://pypi.org/pypi/${encodeURIComponent(pkg.name)}/json`;
}

function latestVersion(metadata, ecosystem) {
  const version = ecosystem === 'npm' ? metadata['dist-tags']?.latest : metadata.info?.version;
  return typeof version === 'string' && version.trim() ? version.trim() : null;
}

function registryDetails(pkg, metadata, now) {
  const dates = releaseDates(metadata, pkg.ecosystem);
  const publishedAt = dates.length ? Math.max(...dates) : null;
  return {
    ecosystem: pkg.ecosystem,
    name: pkg.name,
    version: pkg.version,
    available: true,
    publishedAt: publishedAt === null ? null : new Date(publishedAt).toISOString(),
    ageDays: publishedAt === null ? null : Math.max(0, Math.floor((now - publishedAt) / DAY_MS)),
    repositoryUrl: repositoryUrl(metadata, pkg.ecosystem, pkg.version) || null,
    registryUrl: registryUrl(pkg),
  };
}

/**
 * Scan one npm/PyPI package or dependencies in a package.json manifest.
 * Registry failures are isolated per package; OSV failures fail the scan.
 */
export async function scanPackage(input, { timeoutMs = 20000 } = {}) {
  const normalized = normalizeInput(input);
  const { packages } = normalized;
  let { target } = normalized;
  const signal = AbortSignal.timeout(timeoutMs);
  const registryCache = new Map();
  const registryFailures = new Map();
  const latestLookups = await Promise.allSettled(packages.map((pkg) => (
    pkg.version
      ? Promise.resolve(null)
      : fetchJson(registryUrl(pkg), { signal }, `${pkg.ecosystem} registry`)
  )));
  latestLookups.forEach((result, index) => {
    if (packages[index].version) return;
    if (result.status === 'fulfilled') {
      const metadata = result.value;
      registryCache.set(index, metadata);
      packages[index].version = latestVersion(metadata, packages[index].ecosystem);
    } else {
      registryFailures.set(index, result.reason);
    }
  });
  if (packages.length === 1 && input && typeof input === 'object' &&
      Object.hasOwn(input, 'ecosystem') && Object.hasOwn(input, 'name')) {
    const pkg = packages[0];
    target = `${pkg.ecosystem}:${pkg.name}@${pkg.version || 'latest'}`;
  }

  const osv = await fetchJson(OSV_API, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      queries: packages.map(({ ecosystem, name, version }) => ({
        package: { ecosystem, name }, ...(version && { version }),
      })),
    }),
    signal,
  }, 'OSV');

  const findings = [];
  (osv.results || []).forEach((result, index) => {
    findings.push(...advisoryFindings(packages[index], result));
  });

  const registryResults = await Promise.allSettled(packages.map(async (pkg, index) => {
    if (registryCache.has(index)) return { pkg, metadata: registryCache.get(index) };
    if (registryFailures.has(index)) throw registryFailures.get(index);
    const metadata = await fetchJson(registryUrl(pkg), { signal }, `${pkg.ecosystem} registry`);
    return { pkg, metadata };
  }));
  const failedPackages = [];
  const registryPackages = [];
  const now = Date.now();
  registryResults.forEach((result, index) => {
    if (result.status === 'fulfilled') {
      const { pkg, metadata } = result.value;
      findings.push(...registryFindings(pkg, metadata, now));
      registryPackages.push(registryDetails(pkg, metadata, now));
    } else {
      failedPackages.push(packages[index].name);
      registryPackages.push({
        ecosystem: packages[index].ecosystem,
        name: packages[index].name,
        version: packages[index].version,
        available: false,
        publishedAt: null,
        ageDays: null,
        repositoryUrl: null,
        registryUrl: registryUrl(packages[index]),
      });
    }
  });

  const severity = assetStatus(findings);
  const riskScore = calculateRiskScore(findings);
  const scannedAt = new Date().toISOString();
  const summary = failedPackages.length
    ? `Scanned ${packages.length} package${packages.length === 1 ? '' : 's'}; registry metadata was unavailable for ${failedPackages.join(', ')}. Found ${findings.length} finding${findings.length === 1 ? '' : 's'}.`
    : `Scanned ${packages.length} package${packages.length === 1 ? '' : 's'}; found ${findings.length} finding${findings.length === 1 ? '' : 's'}.`;
  return { target, riskScore, severity, findings, summary, scannedAt, telemetry: { packages: registryPackages } };
}
