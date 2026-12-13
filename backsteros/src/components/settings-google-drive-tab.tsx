import { useCallback, useEffect, useState } from "react";
import type {
  GoogleDriveOAuthStartResult,
  GoogleDriveSettings,
  GoogleDriveTestConnectionResult,
} from "@backsteros/contracts";
import { IntegrationConnectionSettingsView } from "@backsteros/ui";

import { useDesktopApi } from "../lib/api-context";
import {
  settingsSecretInputClassName,
  settingsSecretPlaceholder,
} from "../lib/settings-secret-field";

export function SettingsGoogleDriveTab({
  title,
  description,
  hideHeader = false,
}: {
  title: string;
  description: string;
  hideHeader?: boolean;
}) {
  const { client } = useDesktopApi();
  const [settings, setSettings] = useState<GoogleDriveSettings | null>(null);
  const [clientIdDraft, setClientIdDraft] = useState("");
  const [clientSecretDraft, setClientSecretDraft] = useState("");
  const [refreshTokenDraft, setRefreshTokenDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);

  const loadSettings = useCallback(async () => {
    try {
      const body = await client.requestJson<GoogleDriveSettings>(
        "/api/v1/settings/google-drive",
      );
      setSettings(body);
      setSettingsError(null);
      return body;
    } catch (error) {
      setSettingsError(
        error instanceof Error
          ? error.message
          : "Could not load Google Drive settings.",
      );
      return null;
    }
  }, [client]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  const patchSettings = async (patch: {
    clientId?: string;
    clientSecret?: string;
    refreshToken?: string;
  }): Promise<GoogleDriveSettings | null> => {
    setSaving(true);
    setSettingsError(null);
    try {
      const body = await client.requestJson<GoogleDriveSettings>(
        "/api/v1/settings/google-drive",
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(patch),
        },
      );
      setSettings(body);
      return body;
    } catch (error) {
      setSettingsError(
        error instanceof Error
          ? error.message
          : "Could not save Google Drive settings.",
      );
      return null;
    } finally {
      setSaving(false);
    }
  };

  const onSaveCredentials = async () => {
    const patch: {
      clientId?: string;
      clientSecret?: string;
      refreshToken?: string;
    } = {};
    if (clientIdDraft.trim()) patch.clientId = clientIdDraft.trim();
    if (clientSecretDraft.trim()) patch.clientSecret = clientSecretDraft.trim();
    if (refreshTokenDraft.trim()) patch.refreshToken = refreshTokenDraft.trim();
    if (Object.keys(patch).length === 0) return;
    const body = await patchSettings(patch);
    if (body) {
      setClientIdDraft("");
      setClientSecretDraft("");
      setRefreshTokenDraft("");
    }
  };

  const onClearConnection = async () => {
    await patchSettings({
      clientId: "",
      clientSecret: "",
      refreshToken: "",
    });
  };

  const onConnect = async () => {
    setConnecting(true);
    setSettingsError(null);
    try {
      const result = await client.requestJson<GoogleDriveOAuthStartResult>(
        "/api/v1/settings/google-drive/oauth/start",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        },
      );
      window.open(result.authorizeUrl, "_blank", "noopener,noreferrer");
    } catch (error) {
      setSettingsError(
        error instanceof Error
          ? error.message
          : "Could not start Google Drive OAuth.",
      );
    } finally {
      setConnecting(false);
    }
  };

  const connected = settings?.connected ?? false;

  return (
    <>
      <IntegrationConnectionSettingsView
        title={title}
        headerDescription={description}
        hideHeader={hideHeader}
        connected={settings === null ? undefined : connected}
        body={
          <p>
            Create an OAuth client in{" "}
            <a
              href="https://console.cloud.google.com/apis/credentials"
              target="_blank"
              rel="noreferrer"
            >
              Google Cloud Console
            </a>{" "}
            (or reuse the Calendar client), enable the{" "}
            <strong>Google Drive API</strong>, and add this redirect URI:{" "}
            <code>{settings?.oauthRedirectUri ?? "…"}</code>. Scope is
            read-only for picking and streaming meeting recordings in Firm.
          </p>
        }
        statusLabel={
          settings === null
            ? "Loading…"
            : connected
              ? settings.accountEmail
                ? `Connected (${settings.accountEmail})`
                : "Connected"
              : "Not connected"
        }
        secondaryLabel="Redirect URI"
        secondaryValue={settings?.oauthRedirectUri ?? "—"}
        testDisabled={settings === null || !connected}
        onTestConnection={async () => {
          const result =
            await client.requestJson<GoogleDriveTestConnectionResult>(
              "/api/v1/settings/google-drive/test",
            );
          await loadSettings();
          if (result.ok) return;
          throw new Error(result.error ?? "Connection test failed.");
        }}
      />

      {settingsError ? (
        <p className="settings-error" role="alert">
          {settingsError}
        </p>
      ) : null}

      <section className="settings-card">
        <h2>OAuth client</h2>
        <p>
          Paste the client id and secret from Google Cloud. Optional: paste a
          refresh token directly if you already completed OAuth elsewhere.
        </p>
        <label className="settings-field">
          Client ID
          <input
            type="text"
            autoComplete="off"
            className={settingsSecretInputClassName(
              Boolean(settings?.clientIdConfigured),
            )}
            placeholder={
              settings?.clientIdConfigured
                ? settingsSecretPlaceholder(null)
                : "OAuth client id"
            }
            value={clientIdDraft}
            onChange={(event) => setClientIdDraft(event.target.value)}
          />
        </label>
        <label className="settings-field">
          Client secret
          <input
            type="password"
            autoComplete="off"
            className={settingsSecretInputClassName(
              Boolean(settings?.clientSecretConfigured),
            )}
            placeholder={
              settings?.clientSecretConfigured
                ? settingsSecretPlaceholder(null)
                : "OAuth client secret"
            }
            value={clientSecretDraft}
            onChange={(event) => setClientSecretDraft(event.target.value)}
          />
        </label>
        <label className="settings-field">
          Refresh token (optional)
          <input
            type="password"
            autoComplete="off"
            className={settingsSecretInputClassName(
              Boolean(settings?.refreshTokenConfigured),
            )}
            placeholder={
              settings?.refreshTokenConfigured
                ? settingsSecretPlaceholder(null)
                : "Paste refresh token…"
            }
            value={refreshTokenDraft}
            onChange={(event) => setRefreshTokenDraft(event.target.value)}
          />
        </label>
        <div className="settings-actions">
          <button
            type="button"
            className="btn"
            disabled={saving}
            onClick={() => void onSaveCredentials()}
          >
            Save credentials
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={
              connecting ||
              settings === null ||
              !settings.clientIdConfigured ||
              !settings.clientSecretConfigured
            }
            onClick={() => void onConnect()}
          >
            {connecting ? "Opening…" : "Connect with Google"}
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            disabled={saving || settings === null || !connected}
            onClick={() => void onClearConnection()}
          >
            Disconnect
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            disabled={saving}
            onClick={() => void loadSettings()}
          >
            Refresh status
          </button>
        </div>
      </section>
    </>
  );
}
