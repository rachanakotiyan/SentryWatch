import { useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { scanPackage } from "../services/api";
import { createAsset, getErrorMessage } from "../utils/storage";
import { useToast } from "../context/useToast";

const types = [
  { value: "EMAIL", label: "Email Address", placeholder: "security-team@company.com" },
  { value: "DOMAIN", label: "Domain / URL", placeholder: "company.com or https://company.com" },
  { value: "REPOSITORY", label: "GitHub Repository", placeholder: "owner/repository or github.com/owner/repository" },
  { value: "PACKAGE", label: "Package / Manifest" },
];

const packageNameIsValid = (ecosystem, value) => ecosystem === "npm"
  ? /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(value)
  : /^[a-z0-9][a-z0-9._-]*$/i.test(value);

function validateTarget(type, input) {
  const target = input.trim();
  if (!target) return "This field is required.";

  if (type === "EMAIL" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(target)) {
    return "Enter a valid email address.";
  }

  if (type === "DOMAIN") {
    try {
      const url = new URL(/^https?:\/\//i.test(target) ? target : `https://${target}`);
      if (!["http:", "https:"].includes(url.protocol) || !url.hostname.includes(".") || url.username || url.password) {
        return "Enter a valid domain or HTTP(S) URL.";
      }
    } catch {
      return "Enter a valid domain or HTTP(S) URL.";
    }
  }

  if (type === "REPOSITORY") {
    let path = target;
    if (/^https?:\/\//i.test(path)) {
      try {
        const url = new URL(path);
        if (url.hostname.toLowerCase() !== "github.com") return "Enter a GitHub repository URL or owner/repository.";
        path = url.pathname.replace(/^\/|\/$/g, "");
      } catch {
        return "Enter a valid GitHub repository URL or owner/repository.";
      }
    } else {
      path = path.replace(/^github\.com\//i, "").replace(/\/$/g, "");
    }
    const parts = path.replace(/\.git$/i, "").split("/");
    if (parts.length !== 2 || parts.some((part) => !/^[A-Za-z0-9_.-]+$/.test(part))) {
      return "Enter a repository as owner/repository or a GitHub repository URL.";
    }
  }

  return "";
}

export default function AddAsset({ refreshData }) {
  const navigate = useNavigate();
  const location = useLocation();
  const { showToast } = useToast();

  const [type, setType] = useState("EMAIL");
  const [target, setTarget] = useState("");
  const [name, setName] = useState("");
  const [packageMode, setPackageMode] = useState("single");
  const [ecosystem, setEcosystem] = useState("npm");
  const [packageName, setPackageName] = useState("");
  const [version, setVersion] = useState("");
  const [manifest, setManifest] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const selectedType = types.find((item) => item.value === type);

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (type === "PACKAGE") {
      let payload;
      if (packageMode === "single") {
        const normalizedName = packageName.trim();
        if (!normalizedName || normalizedName.length > 214 || !packageNameIsValid(ecosystem, normalizedName)) {
          setError("Enter a valid package name for the selected ecosystem.");
          return;
        }
        payload = {
          ecosystem,
          name: normalizedName,
          ...(version.trim() ? { version: version.trim() } : {}),
        };
      } else {
        if (!manifest.trim()) {
          setError("Paste a package.json manifest to scan.");
          return;
        }
        try {
          const parsed = JSON.parse(manifest);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            setError("Manifest must be a package.json object.");
            return;
          }
        } catch {
          setError("Manifest must be valid JSON.");
          return;
        }
        payload = { manifest: manifest.trim() };
      }

      setError("");
      setSubmitting(true);
      try {
        const result = await scanPackage(payload);
        showToast(`Package scan complete. Risk score: ${result.riskScore}/100 (${result.severity}).`, "success");
        await refreshData();
        navigate(`/app/assets/${result.asset.id}`, {
          state: { packageScan: result, from: location.pathname },
        });
      } catch (requestError) {
        const msg = getErrorMessage(requestError, "Could not scan this package.");
        setError(msg);
        showToast(msg, "error");
      } finally {
        setSubmitting(false);
      }
      return;
    }

    const validationError = validateTarget(type, target);
    if (validationError) {
      setError(validationError);
      return;
    }

    setError("");
    setSubmitting(true);
    try {
      const asset = await createAsset({
        type,
        target: target.trim(),
        ...(name.trim() ? { name: name.trim() } : {}),
      });
      showToast(`Asset ${asset.name || asset.target} added successfully. Starting initial scan...`, "success");
      await refreshData();
      navigate(`/app/assets/${asset.id}`, { state: { scanImmediately: true, from: location.pathname } });
    } catch (requestError) {
      const msg = getErrorMessage(requestError, "Could not add this asset.");
      setError(msg);
      showToast(msg, "error");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="anim-fade-in add-asset-page">
      <header className="page-heading">
        <div className="page-heading-row">
          <div>
            <h1>Register monitored asset</h1>
            <p>Add a domain, corporate email address, GitHub repository, or package dependency to scan.</p>
          </div>
          <Link to="/app" className="btn btn-secondary">
            &larr; Back to dashboard
          </Link>
        </div>
      </header>

      <section className="card add-asset-card">
        <div className="asset-type-tabs" role="tablist" aria-label="Asset type selection">
          {types.map((item) => (
            <button
              key={item.value}
              type="button"
              role="tab"
              aria-selected={type === item.value}
              className={`asset-type-tab${type === item.value ? " active" : ""}`}
              onClick={() => { setType(item.value); setError(""); }}
            >
              {item.label}
            </button>
          ))}
        </div>

        <form onSubmit={handleSubmit} noValidate>
          {type === "PACKAGE" ? (
            <>
              <div className="asset-type-tabs package-mode-tabs" role="tablist" aria-label="Package scan mode">
                {[
                  { value: "single", label: "Single Package" },
                  { value: "manifest", label: "Paste Manifest" },
                ].map((mode) => (
                  <button
                    key={mode.value}
                    type="button"
                    role="tab"
                    aria-selected={packageMode === mode.value}
                    className={`asset-type-tab${packageMode === mode.value ? " active" : ""}`}
                    onClick={() => { setPackageMode(mode.value); setError(""); }}
                  >
                    {mode.label}
                  </button>
                ))}
              </div>

              {packageMode === "single" ? (
                <>
                  <div className="form-group">
                    <label className="form-label" htmlFor="package-ecosystem">Ecosystem</label>
                    <select
                      id="package-ecosystem"
                      className="form-input"
                      value={ecosystem}
                      onChange={(event) => { setEcosystem(event.target.value); setError(""); }}
                    >
                      <option value="npm">npm</option>
                      <option value="PyPI">PyPI</option>
                    </select>
                  </div>
                  <div className="form-group">
                    <label className="form-label" htmlFor="package-name">Package name</label>
                    <input
                      id="package-name"
                      className="form-input"
                      type="text"
                      value={packageName}
                      onChange={(event) => { setPackageName(event.target.value); setError(""); }}
                      placeholder={ecosystem === "npm" ? "e.g. express or @scope/package" : "e.g. requests"}
                      autoFocus
                      required
                    />
                  </div>
                  <div className="form-group">
                    <label className="form-label" htmlFor="package-version">
                      Version <span className="optional-label">(optional; defaults to latest)</span>
                    </label>
                    <input
                      id="package-version"
                      className="form-input"
                      type="text"
                      value={version}
                      onChange={(event) => { setVersion(event.target.value); setError(""); }}
                      placeholder="e.g. 1.2.3"
                    />
                    <p className="form-hint">
                      Checks OSV advisories and registry metadata for the selected package version.
                    </p>
                  </div>
                </>
              ) : (
                <div className="form-group">
                  <label className="form-label" htmlFor="package-manifest">package.json contents</label>
                  <textarea
                    id="package-manifest"
                    className="form-input package-manifest-input"
                    value={manifest}
                    onChange={(event) => { setManifest(event.target.value); setError(""); }}
                    placeholder={'{\n  "dependencies": {\n    "express": "^4.18.0"\n  },\n  "devDependencies": {\n    "vite": "^5.0.0"\n  }\n}'}
                    rows={12}
                    spellCheck="false"
                    required
                  />
                  <p className="form-hint">
                    Scans dependencies and devDependencies against OSV and npm registry metadata.
                  </p>
                </div>
              )}
            </>
          ) : (
            <div className="form-group">
              <label className="form-label" htmlFor="asset-target">{selectedType.label}</label>
              <input
                id="asset-target"
                className="form-input"
                type={type === "EMAIL" ? "email" : "text"}
                value={target}
                onChange={(event) => { setTarget(event.target.value); setError(""); }}
                placeholder={selectedType.placeholder}
                autoFocus
                required
              />
              <p className="form-hint">
                {type === "EMAIL" && "Checks against public data breach databases (free XposedOrNot lookup, or HIBP if a key is set)."}
                {type === "DOMAIN" && "Inspects certificate trust, validity window, and RSA bit length over live port 443 TLS handshake."}
                {type === "REPOSITORY" && "Inspects public git trees for tracked secrets, private keys, and environment files without cloning."}
              </p>
            </div>
          )}

          {type !== "PACKAGE" && (
            <div className="form-group">
              <label className="form-label" htmlFor="asset-name">
                Friendly Display Name <span className="optional-label">(optional)</span>
              </label>
              <input
                id="asset-name"
                className="form-input"
                type="text"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="e.g. Production API Gateway"
                maxLength={120}
              />
            </div>
          )}

          {error && <div className="notice notice-error" role="alert">{error}</div>}

          <div className="form-actions-row">
            <button
              className="btn btn-primary auth-submit"
              type="submit"
              disabled={submitting || (type === "PACKAGE"
                ? packageMode === "single" ? !packageName.trim() : !manifest.trim()
                : !target.trim())}
            >
              {submitting
                ? type === "PACKAGE" ? "Scanning packages..." : "Registering & initiating scan..."
                : type === "PACKAGE" ? "Scan packages now" : "Add asset and scan now"}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
