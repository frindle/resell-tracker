'use client';

import { useEffect, useState } from 'react';
import { SECRET_PLACEHOLDER } from '@/lib/secretPlaceholder';
import PhoneUploads from '@/components/PhoneUploads';
import AlertHealthPanel from '@/components/AlertHealthPanel';
import MoneyTabs from '@/components/MoneyTabs';
import { AMAZON_BUTTON_COMMAND } from '@/lib/amazonSync';
import { commandTarget, commandWorker } from '@/lib/commandWorker';
import {
  COSTCO_AUTO_HOURS_KEY, DEFAULT_HOURS as DEFAULT_COSTCO_HOURS, sanitizeHours, type AutoPlan,
} from '@/lib/costcoAutoSync';
import { costcoAutoSyncLine } from '@/lib/syncStatus';
import { EGIFT_DEFAULT_EMAIL_KEY, EGIFT_DEFAULT_EMAIL_MASKED_KEY } from '@/lib/egiftEmail';
import { COSTCO_REWARD_DEFAULT_RATE, COSTCO_REWARD_RATE_KEY, parseRewardRate } from '@/lib/costcoReward';
import { CANCEL_REDUCE_KEY, cancelReduceOn } from '@/lib/cancelReducePlan';
import { AUTO_RELEASE_KEY, EDIT_WINDOW_KEY, DEFAULT_WINDOW_HOURS, autoReleaseOn, parseWindowHours } from '@/lib/bgAutoRelease';

type ConnState = 'idle' | 'testing' | 'ok' | 'fail';
type User = { id: number; name: string; _count: { orders: number } };
type PortalRate = { id: number; merchant: string; category: string | null; portal: string; rate: string };

export default function SettingsPage() {
  // BFMR
  // Saved secrets: 'set' or 'unreadable' (stored, but this server can't decrypt it). The fields stay empty; the mask is only a placeholder.
  const [secretState, setSecretState] = useState<Record<string, 'set' | 'unreadable'>>({});
  const isSet = (k: string) => Boolean(secretState[k]);
  const maskFor = (k: string, fallback: string) => (isSet(k) ? SECRET_PLACEHOLDER : fallback);
  const typed = (k: string, v: string): Record<string, string> => (v ? { [k]: v } : {}); // blank = unchanged
  async function clearSecret(k: string) {
    const res = await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clear: [k] }),
    });
    if (res.ok) setSecretState(prev => { const n = { ...prev }; delete n[k]; return n; });
  }
  const secretNote = (k: string) => isSet(k) && (
    <span className="text-xs text-gray-500 flex items-center gap-2">
      {secretState[k] === 'unreadable' ? "Saved, but can't be read: check EXTENSION_DATA_KEY" : 'Saved. Leave blank to keep it.'}
      <button type="button" onClick={() => clearSecret(k)} className="underline hover:text-gray-300">Clear</button>
    </span>
  );
  const [bfmrKey, setBfmrKey] = useState('');
  const [bfmrSecret, setBfmrSecret] = useState('');
  const [bfmrConn, setBfmrConn] = useState<ConnState>('idle');
  const [bfmrConnMsg, setBfmrConnMsg] = useState('');
  const [bfmrSyncStart, setBfmrSyncStart] = useState('');

  // Headless sidecar VNC access — per-user password, so anyone with a
  // configured password can connect to the shared automation display.
  const [vncPassword, setVncPassword] = useState('');
  const [costcoRate, setCostcoRate] = useState(String(COSTCO_REWARD_DEFAULT_RATE));
  const [costcoRateSaved, setCostcoRateSaved] = useState<'idle' | 'saving' | 'saved' | 'fail'>('idle');
  const [egiftEmail, setEgiftEmail] = useState('');
  const [egiftMasked, setEgiftMasked] = useState('');
  const [egiftSaved, setEgiftSaved] = useState<'idle' | 'saving' | 'saved' | 'fail'>('idle');
  const [vncSaved, setVncSaved] = useState(false);
  const [sidecarInfo, setSidecarInfo] = useState<{ ip?: string; port: number; novncPort?: number; novncUrl?: string; novncPath?: string } | null>(null);

  // Shared order email inbox (one Gmail for every tracker user)
  const [gmailAddress, setGmailAddress] = useState('');
  const [gmailPassword, setGmailPassword] = useState('');
  const [gmailConfigured, setGmailConfigured] = useState(false);
  const [gmailSaved, setGmailSaved] = useState(false);
  const [gmailSaveErr, setGmailSaveErr] = useState('');
  const [gmailConn, setGmailConn] = useState<ConnState>('idle');
  const [gmailConnMsg, setGmailConnMsg] = useState('');
  const [inboxMode, setInboxMode] = useState<'gmail' | 'cloudflare'>('gmail');
  const [cfUrl, setCfUrl] = useState('');
  const [cfToken, setCfToken] = useState('');
  const [cfConfigured, setCfConfigured] = useState(false);

  // BuyingGroup
  const [bgEmail, setBgEmail] = useState('');
  const [bgPassword, setBgPassword] = useState('');
  const [bgSaved, setBgSaved] = useState(false);
  const [bgConn, setBgConn] = useState<ConnState>('idle');
  const [bgConnMsg, setBgConnMsg] = useState('');
  const [bgSyncStart, setBgSyncStart] = useState('');
  const [bgSession, setBgSession] = useState<{ state: 'none' | 'ok' | 'expired'; refreshExpiresAt: string | null; expiredAt: string | null } | null>(null);
  const [bgPaste, setBgPaste] = useState('');
  const [bgPasteMsg, setBgPasteMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [cancelReduce, setCancelReduce] = useState(false);
  const [cancelReduceState, setCancelReduceState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [autoRelease, setAutoRelease] = useState(true);
  const [autoReleaseState, setAutoReleaseState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [editWindow, setEditWindow] = useState(String(DEFAULT_WINDOW_HOURS));
  const [editWindowState, setEditWindowState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');

  // BigSky
  const [bigskyCookie, setBigskyCookie] = useState('');
  const [bigskySaved, setBigskySaved] = useState(false);
  const [bigskyEmail, setBigskyEmail] = useState('');
  const [bigskyOtp, setBigskyOtp] = useState('');
  const [bigskyOtpSent, setBigskyOtpSent] = useState(false);
  const [bigskyAuthBusy, setBigskyAuthBusy] = useState(false);
  const [bigskyAuthMsg, setBigskyAuthMsg] = useState('');
  const [bigskyExpires, setBigskyExpires] = useState('');
  const [bigskyNeedsLogin, setBigskyNeedsLogin] = useState('');

  async function sendBigskyOtp() {
    setBigskyAuthBusy(true);
    setBigskyAuthMsg('');
    try {
      const res = await fetch('/api/bigsky/auth/send-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: bigskyEmail }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setBigskyOtpSent(true);
      setBigskyAuthMsg(`Code sent to ${data.email}. Check your email.`);
    } catch (e) {
      setBigskyAuthMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBigskyAuthBusy(false);
    }
  }

  async function verifyBigskyOtp() {
    setBigskyAuthBusy(true);
    setBigskyAuthMsg('');
    try {
      const res = await fetch('/api/bigsky/auth/verify-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: bigskyEmail, otp: bigskyOtp }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setBigskyAuthMsg('Signed in — session cookie saved. Tracking submission is ready.');
      setBigskyOtp('');
      setBigskyOtpSent(false);
      setBigskyNeedsLogin('');
      if (data.expiresAt) setBigskyExpires(data.expiresAt);
    } catch (e) {
      setBigskyAuthMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBigskyAuthBusy(false);
    }
  }

  // CardCenter
  const [ccEmail, setCcEmail] = useState('');
  const [ccPassword, setCcPassword] = useState('');
  const [ccSaved, setCcSaved] = useState(false);
  const [ccSendImages, setCcSendImages] = useState(false);
  const [ccSendImagesState, setCcSendImagesState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [backfill, setBackfill] = useState<{ cards: number; photos: number; receipts: number; reservations: number; ambiguous: number } | null>(null);
  const [backfillBusy, setBackfillBusy] = useState(false);
  const [backfillMsg, setBackfillMsg] = useState('');
  const loadBackfill = () => fetch('/api/cardcenter/images/backfill').then(r => r.json()).then(d => { if (!d.error) setBackfill(d); }).catch(() => {});
  async function sendBackfill() {
    setBackfillBusy(true);
    setBackfillMsg('');
    try {
      const d = await fetch('/api/cardcenter/images/backfill', { method: 'POST' }).then(r => r.json());
      setBackfillMsg(d.error ? d.error : d.busy ? 'Already running' : `Sent ${d.sentCards ?? 0}, failed ${d.failedCards ?? 0}${d.receiptsSent ? `, ${d.receiptsSent} receipt(s) sent` : ''}${d.remainingReservations ? `, ${d.remainingReservations} reservation(s) left for the next run` : ''}`);
    } catch (e) { setBackfillMsg(String(e)); }
    setBackfillBusy(false);
    loadBackfill();
  }
  const [ccConn, setCcConn] = useState<ConnState>('idle');
  const [ccConnMsg, setCcConnMsg] = useState('');

  // Ignored portals
  const [ignoredPortals, setIgnoredPortals] = useState<string[]>([]);

  async function toggleIgnoredPortal(portal: string) {
    const next = ignoredPortals.includes(portal)
      ? ignoredPortals.filter(p => p !== portal)
      : [...ignoredPortals, portal];
    setIgnoredPortals(next);
    await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ignored_portals: JSON.stringify(next) }),
    });
  }

  // Cross-group flag threshold (dollars per unit)
  const [crossThreshold, setCrossThreshold] = useState('1');
  async function saveCrossThreshold(v: string) {
    await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cross_group_threshold: v.trim() }),
    });
  }

  // Portal Rates
  const [portalRates, setPortalRates] = useState<PortalRate[]>([]);
  const [prMerchant, setPrMerchant] = useState('');
  const [prCategory, setPrCategory] = useState('');
  const [prPortal, setPrPortal] = useState('');
  const [prRate, setPrRate] = useState('');
  const [prClickUrl, setPrClickUrl] = useState('');
  const [prAdding, setPrAdding] = useState(false);
  const [prError, setPrError] = useState('');

  // Pushover
  const [pushoverUserKey, setPushoverUserKey] = useState('');
  const [pushoverAppToken, setPushoverAppToken] = useState('');
  const [pushoverSaved, setPushoverSaved] = useState(false);
  const [pushoverConn, setPushoverConn] = useState<ConnState>('idle');
  const [pushoverConnMsg, setPushoverConnMsg] = useState('');

  // Users
  const [users, setUsers] = useState<User[]>([]);
  const [newUserName, setNewUserName] = useState('');
  const [userError, setUserError] = useState('');

  // Extension commands
  const [extCmdMsg, setExtCmdMsg] = useState<Record<string, string>>({});
  const [extCmds, setExtCmds] = useState<{ id: number; type: string; status: string; result: string | null; createdAt: string; updatedAt: string; claimedBy: string | null }[]>([]);
  // Costco auto-sync: the saved interval, and the server planner's answer for the status line
  // (not worked out here from the short command list, which forgets older runs).
  const [costcoHours, setCostcoHours] = useState(String(DEFAULT_COSTCO_HOURS));
  const [costcoHoursSaved, setCostcoHoursSaved] = useState<'idle' | 'saving' | 'saved' | 'fail'>('idle');
  const [costcoAuto, setCostcoAuto] = useState<AutoPlan | null>(null);

  // Danger zone
  const [deleting, setDeleting] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState(false);

  function loadPortalRates() {
    fetch('/api/portal-rates').then(r => r.json()).then(setPortalRates).catch(() => {});
  }

  function loadUsers() {
    fetch('/api/users').then(r => r.json()).then(setUsers);
  }

  function loadExtCmds() {
    fetch('/api/extension/commands?all=1').then(r => r.json()).then(setExtCmds).catch(() => {});
    loadCostcoAuto();
  }

  function loadCostcoAuto() {
    fetch('/api/extension/commands?costcoAuto=1')
      .then(r => (r.ok ? r.json() : null))
      .then((p: AutoPlan | null) => { if (p && typeof p.enabled === 'boolean') setCostcoAuto(p); })
      .catch(() => {});
  }

  useEffect(() => {
    loadPortalRates();
    loadUsers();
    loadExtCmds();
    fetch('/api/sidecar/info').then(r => r.json()).then(setSidecarInfo).catch(() => {});
    loadBgSession();
    fetch('/api/email/inbox')
      .then(r => r.json())
      .then((d: { mode?: string; address?: string; cfUrl?: string; gmailConfigured?: boolean; cfConfigured?: boolean }) => {
        if (d.address) setGmailAddress(d.address);
        if (d.cfUrl) setCfUrl(d.cfUrl);
        if (d.mode === 'cloudflare') setInboxMode('cloudflare');
        setGmailConfigured(Boolean(d.gmailConfigured));
        setCfConfigured(Boolean(d.cfConfigured));
      })
      .catch(() => {});
    fetch('/api/settings')
      .then(r => r.json())
      .then((s: Record<string, string>) => {
        const st: Record<string, 'set' | 'unreadable'> = {};
        for (const k of ['bfmr_api_key', 'bfmr_api_secret', 'bg_password', 'bigsky_cookie', 'vnc_password', 'cc_password', 'pushover_app_token']) {
          if (s[`${k}_set`] === 'true') st[k] = s[`${k}_unreadable`] === 'true' ? 'unreadable' : 'set';
        }
        setSecretState(st);
        if (s.bfmr_sync_start_date) setBfmrSyncStart(s.bfmr_sync_start_date);
        if (s.bg_email) setBgEmail(s.bg_email);
        if (s.bg_sync_start_date) setBgSyncStart(s.bg_sync_start_date);
        if (s.bigsky_email) setBigskyEmail(s.bigsky_email);
        if (s.bigsky_session_expires) setBigskyExpires(s.bigsky_session_expires);
        if (s.bigsky_needs_login) setBigskyNeedsLogin(s.bigsky_needs_login);
        setCostcoRate(String(parseRewardRate(s[COSTCO_REWARD_RATE_KEY])));
        setCostcoHours(String(sanitizeHours(s[COSTCO_AUTO_HOURS_KEY])));
        setEgiftMasked(s[EGIFT_DEFAULT_EMAIL_MASKED_KEY] ?? '');
        if (s.cc_email) setCcEmail(s.cc_email);
        if (s.cc_send_images === 'true') setCcSendImages(true);
        setCancelReduce(cancelReduceOn(s[CANCEL_REDUCE_KEY]));
        setAutoRelease(autoReleaseOn(s[AUTO_RELEASE_KEY]));
        setEditWindow(String(parseWindowHours(s[EDIT_WINDOW_KEY])));
        loadBackfill();
        if (s.pushover_user_key) setPushoverUserKey(s.pushover_user_key);
        if (s.cross_group_threshold) setCrossThreshold(s.cross_group_threshold);
        if (s.ignored_portals) {
          try { setIgnoredPortals(JSON.parse(s.ignored_portals)); } catch {}
        }
      });
  }, []);

  // BFMR's website login is reCAPTCHA-gated, so the server can't sign in with an
  // email and password. Everything goes through the official API instead: the
  // key and secret from BFMR's API keys page (bfmr.com/developer-tools). They are checked against BFMR
  // before saving, and writes switch to the API (bfmr_write_transport = rest).
  async function saveBfmr() {
    const apiKey = bfmrKey.trim();
    const apiSecret = bfmrSecret.trim();
    if ((!apiKey && !isSet('bfmr_api_key')) || (!apiSecret && !isSet('bfmr_api_secret'))) return;
    setBfmrConn('testing');
    setBfmrConnMsg('');
    try {
      const test = await fetch('/api/bfmr/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey, apiSecret }),
      });
      if (!test.ok) {
        setBfmrConn('fail');
        setBfmrConnMsg(test.status === 401 ? 'BFMR rejected this key and secret' : (await test.text()) || `BFMR answered ${test.status}`);
        return;
      }
      const saved = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...typed('bfmr_api_key', apiKey),
          ...typed('bfmr_api_secret', apiSecret),
          bfmr_sync_start_date: bfmrSyncStart,
          bfmr_write_transport: 'rest',
        }),
      });
      if (!saved.ok) { setBfmrConn('fail'); setBfmrConnMsg(`Couldn't save (${saved.status})`); return; }
      setSecretState(prev => ({ ...prev, bfmr_api_key: 'set', bfmr_api_secret: 'set' }));
      setBfmrKey(''); setBfmrSecret('');
      setBfmrConn('ok');
    } catch (e) {
      setBfmrConn('fail');
      setBfmrConnMsg(String(e));
    }
  }

  async function saveVnc() {
    // The API silently drops any password under 6 chars (never surfaced
    // to the user before -- confirmed live tonight: a too-short password
    // saved with no error, then the sidecar's password file just never
    // updated, with "password check failed" the only visible symptom).
    if (vncPassword.length < 6) return;
    await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ vnc_password: vncPassword }),
    });
    setSecretState(prev => ({ ...prev, vnc_password: 'set' }));
    setVncPassword('');
    setVncSaved(true);
    setTimeout(() => setVncSaved(false), 2000);
  }

  async function saveGmail() {
    setGmailSaveErr('');
    const res = await fetch('/api/email/inbox', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(inboxMode === 'cloudflare'
        ? { mode: 'cloudflare', cfUrl, cfToken }
        : { mode: 'gmail', address: gmailAddress, appPassword: gmailPassword }),
    });
    if (!res.ok) {
      const d = await res.json().catch(() => ({})) as { error?: string };
      setGmailSaveErr(d.error ?? `Save failed (HTTP ${res.status})`);
      return;
    }
    if (inboxMode === 'cloudflare') {
      setCfConfigured(Boolean(cfUrl && (cfToken || cfConfigured)));
      setCfToken('');
    } else {
      setGmailConfigured(Boolean(gmailAddress && (gmailPassword || gmailConfigured)));
      setGmailPassword('');
    }
    setGmailSaved(true);
    setTimeout(() => setGmailSaved(false), 2000);
    setGmailConn('idle');
  }

  const inboxReady = inboxMode === 'cloudflare'
    ? Boolean(cfUrl && (cfToken || cfConfigured))
    : Boolean(gmailAddress && (gmailPassword || gmailConfigured));

  async function testGmail() {
    if (!inboxReady) return;
    setGmailConn('testing');
    setGmailConnMsg('');
    try {
      const res = await fetch('/api/email/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(inboxMode === 'cloudflare'
          ? { mode: 'cloudflare', cfUrl, cfToken }
          : { address: gmailAddress, appPassword: gmailPassword }),
      });
      if (res.ok) { setGmailConn('ok'); } else { setGmailConn('fail'); setGmailConnMsg(await res.text()); }
    } catch (e) {
      setGmailConn('fail'); setGmailConnMsg(String(e));
    }
  }

  async function saveBg() {
    await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bg_email: bgEmail, ...typed('bg_password', bgPassword), bg_sync_start_date: bgSyncStart }),
    });
    if (bgPassword) { setSecretState(prev => ({ ...prev, bg_password: 'set' })); setBgPassword(''); }
    setBgSaved(true);
    setTimeout(() => setBgSaved(false), 2000);
    setBgConn('idle');
  }

  async function testBg() {
    if (!bgEmail || (!bgPassword && !isSet('bg_password'))) return;
    setBgConn('testing');
    setBgConnMsg('');
    try {
      const res = await fetch('/api/buyinggroup/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: bgEmail, password: bgPassword }),
      });
      if (res.ok) {
        setBgConn('ok');
        loadBgSession();
      } else {
        setBgConn('fail');
        setBgConnMsg(await res.text());
      }
    } catch (e) {
      setBgConn('fail');
      setBgConnMsg(String(e));
    }
  }

  function loadBgSession() {
    fetch('/api/buyinggroup/session').then(r => (r.ok ? r.json() : null)).then(setBgSession).catch(() => {});
  }

  async function pasteBgSession() {
    setBgPasteMsg(null);
    try {
      const res = await fetch('/api/buyinggroup/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refresh: bgPaste }),
      });
      if (res.ok) {
        const d = (await res.json()) as { refreshExpiresAt: string | null };
        setBgPaste('');
        setBgPasteMsg({ ok: true, text: d.refreshExpiresAt ? `Session saved, good until ${new Date(d.refreshExpiresAt).toLocaleString()}` : 'Session saved' });
        loadBgSession();
      } else {
        setBgPasteMsg({ ok: false, text: await res.text() });
      }
    } catch (e) {
      setBgPasteMsg({ ok: false, text: String(e) });
    }
  }

  async function saveBigsky() {
    await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(typed('bigsky_cookie', bigskyCookie)),
    });
    if (bigskyCookie) { setSecretState(prev => ({ ...prev, bigsky_cookie: 'set' })); setBigskyCookie(''); }
    setBigskySaved(true);
    setTimeout(() => setBigskySaved(false), 2000);
  }

  async function saveCc() {
    await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cc_email: ccEmail, ...typed('cc_password', ccPassword), cc_send_images: ccSendImages ? 'true' : 'false' }),
    });
    if (ccPassword) { setSecretState(prev => ({ ...prev, cc_password: 'set' })); setCcPassword(''); }
    setCcSaved(true);
    setTimeout(() => setCcSaved(false), 2000);
    setCcConn('idle');
  }

  // Saves the moment it is clicked, like the photo toggle below.
  async function toggleCancelReduce(on: boolean) {
    const prev = cancelReduce;
    setCancelReduce(on);
    setCancelReduceState('saving');
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ [CANCEL_REDUCE_KEY]: on ? 'true' : 'false' }),
      });
      if (!res.ok) throw new Error(String(res.status));
      setCancelReduceState('saved');
      setTimeout(() => setCancelReduceState(st => (st === 'saved' ? 'idle' : st)), 2000);
    } catch {
      setCancelReduce(prev);
      setCancelReduceState('error');
    }
  }

  async function toggleAutoRelease(on: boolean) {
    const prev = autoRelease;
    setAutoRelease(on);
    setAutoReleaseState('saving');
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ [AUTO_RELEASE_KEY]: on ? 'true' : 'false' }),
      });
      if (!res.ok) throw new Error(String(res.status));
      setAutoReleaseState('saved');
      setTimeout(() => setAutoReleaseState(st => (st === 'saved' ? 'idle' : st)), 2000);
    } catch {
      setAutoRelease(prev);
      setAutoReleaseState('error');
    }
  }

  // Saved when the field loses focus; an invalid value falls back to the default.
  async function saveEditWindow() {
    const hours = parseWindowHours(editWindow);
    setEditWindow(String(hours));
    setEditWindowState('saving');
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ [EDIT_WINDOW_KEY]: String(hours) }),
      });
      if (!res.ok) throw new Error(String(res.status));
      setEditWindowState('saved');
      setTimeout(() => setEditWindowState(st => (st === 'saved' ? 'idle' : st)), 2000);
    } catch {
      setEditWindowState('error');
    }
  }

  // The photo toggle saves the moment it is clicked; it doesn't wait for Save.
  async function toggleCcSendImages(on: boolean) {
    const prev = ccSendImages;
    setCcSendImages(on);
    setCcSendImagesState('saving');
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cc_send_images: on ? 'true' : 'false' }),
      });
      if (!res.ok) throw new Error(String(res.status));
      setCcSendImagesState('saved');
      setTimeout(() => setCcSendImagesState(st => (st === 'saved' ? 'idle' : st)), 2000);
    } catch {
      setCcSendImages(prev);
      setCcSendImagesState('error');
    }
  }

  async function testCc() {
    if (!ccEmail || (!ccPassword && !isSet('cc_password'))) return;
    setCcConn('testing');
    setCcConnMsg('');
    try {
      const res = await fetch('/api/cardcenter/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: ccEmail, password: ccPassword }),
      });
      if (res.ok) { setCcConn('ok'); } else { setCcConn('fail'); setCcConnMsg(await res.text()); }
    } catch (e) {
      setCcConn('fail'); setCcConnMsg(String(e));
    }
  }

  async function saveCostcoRate() {
    setCostcoRateSaved('saving');
    const rate = parseRewardRate(costcoRate);
    const res = await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ [COSTCO_REWARD_RATE_KEY]: String(rate) }),
    }).catch(() => null);
    setCostcoRate(String(rate));
    setCostcoRateSaved(res?.ok ? 'saved' : 'fail');
    setTimeout(() => setCostcoRateSaved('idle'), 2000);
  }

  async function saveCostcoHours() {
    setCostcoHoursSaved('saving');
    const hours = sanitizeHours(costcoHours);
    const res = await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ [COSTCO_AUTO_HOURS_KEY]: String(hours) }),
    }).catch(() => null);
    setCostcoHours(String(hours));
    setCostcoHoursSaved(res?.ok ? 'saved' : 'fail');
    if (res?.ok) loadCostcoAuto();
    setTimeout(() => setCostcoHoursSaved('idle'), 2000);
  }

  // The address is validated and encrypted server-side; only a mask comes back.
  async function saveEgiftEmail(clear: boolean) {
    setEgiftSaved('saving');
    const res = await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ [EGIFT_DEFAULT_EMAIL_KEY]: clear ? '' : egiftEmail.trim() }),
    }).catch(() => null);
    if (res?.ok) {
      setEgiftEmail('');
      const s = await fetch('/api/settings').then(r => r.json()).catch(() => ({})) as Record<string, string>;
      setEgiftMasked(s[EGIFT_DEFAULT_EMAIL_MASKED_KEY] ?? '');
    }
    setEgiftSaved(res?.ok ? 'saved' : 'fail');
    setTimeout(() => setEgiftSaved('idle'), 2000);
  }

  async function savePushover() {
    await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pushover_user_key: pushoverUserKey, ...typed('pushover_app_token', pushoverAppToken) }),
    });
    if (pushoverAppToken) { setSecretState(prev => ({ ...prev, pushover_app_token: 'set' })); setPushoverAppToken(''); }
    setPushoverSaved(true);
    window.dispatchEvent(new Event('alert-health'));
    setTimeout(() => setPushoverSaved(false), 2000);
    setPushoverConn('idle');
  }

  async function testPushover() {
    if (!pushoverUserKey || (!pushoverAppToken && !isSet('pushover_app_token'))) return;
    setPushoverConn('testing');
    setPushoverConnMsg('');
    try {
      const res = await fetch('/api/pushover/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userKey: pushoverUserKey, appToken: pushoverAppToken }),
      });
      if (res.ok) { setPushoverConn('ok'); } else { setPushoverConn('fail'); setPushoverConnMsg(await res.text()); }
      window.dispatchEvent(new Event('alert-health'));
    } catch (e) {
      setPushoverConn('fail'); setPushoverConnMsg(String(e));
    }
  }

  async function addPortalRate() {
    if (!prMerchant.trim() || !prPortal.trim() || !prRate.trim()) return;
    setPrAdding(true);
    setPrError('');
    try {
      const res = await fetch('/api/portal-rates', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ merchant: prMerchant, category: prCategory || undefined, portal: prPortal, rate: prRate, clickUrl: prClickUrl.trim() || undefined }),
      });
      if (!res.ok) { setPrError(await res.text()); return; }
      setPrMerchant(''); setPrCategory(''); setPrPortal(''); setPrRate(''); setPrClickUrl('');
      loadPortalRates();
    } catch (e) {
      setPrError(String(e));
    } finally {
      setPrAdding(false);
    }
  }

  async function deletePortalRate(id: number) {
    await fetch(`/api/portal-rates/${id}`, { method: 'DELETE' });
    setPortalRates(prev => prev.filter(r => r.id !== id));
  }

  async function addUser() {
    setUserError('');
    if (!newUserName.trim()) return;
    const res = await fetch('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: newUserName.trim() }),
    });
    if (res.ok) {
      setNewUserName('');
      loadUsers();
    } else {
      const d = await res.json();
      setUserError(d.error ?? 'Failed');
    }
  }

  async function deleteAllOrders() {
    setDeleting(true);
    await fetch('/api/orders', { method: 'DELETE' });
    setDeleting(false);
    setDeleteConfirm(false);
    loadUsers();
  }

  async function queueExtCmd(origType: string) {
    // "Sync Amazon" goes to the browser extension (passive page capture), never the sidecar.
    const isAmazon = origType === 'SYNC_AMAZON';
    const type = isAmazon ? AMAZON_BUTTON_COMMAND.type : origType;
    // Which worker runs a type is lib/commandWorker.ts's call. SYNC_BIGSKY has
    // no fixed worker and stays untargeted so a real extension claims it.
    const target = commandTarget(type);
    const toExtension = commandWorker(type) === 'extension';
    setExtCmdMsg(prev => ({ ...prev, [origType]: 'Queuing…' }));
    try {
      const res = await fetch('/api/extension/commands', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // See the matching comment in app/orders/page.tsx's syncPlatform():
        // an untargeted command is claimable by any poller of the shared
        // queue, including a real browser extension still installed
        // somewhere. Target the sidecar for the types it actually handles;
        // leave SYNC_BIGSKY (not sidecar-handled) untargeted so it still
        // reaches a real extension.
        body: JSON.stringify({ type, ...(target ? { targetBrowser: target } : {}) }),
      });
      if (res.ok) {
        setExtCmdMsg(prev => ({ ...prev, [origType]: toExtension ? 'Queued for the browser extension' : 'Queued ✓' }));
        setTimeout(() => setExtCmdMsg(prev => ({ ...prev, [origType]: '' })), 3000);
        loadExtCmds();
      } else {
        setExtCmdMsg(prev => ({ ...prev, [origType]: 'Failed' }));
      }
    } catch (e) {
      setExtCmdMsg(prev => ({ ...prev, [origType]: String(e) }));
    }
  }

  async function removeUser(id: number) {
    if (!confirm('Delete this user? Their orders will be unassigned.')) return;
    await fetch(`/api/users/${id}`, { method: 'DELETE' });
    loadUsers();
  }

  return (
    <div className="space-y-8 max-w-2xl">
      <div>
        <h1 className="text-2xl font-bold">Settings</h1>
        <p className="text-gray-400 text-sm mt-1">Configure integrations and preferences.</p>
      </div>

      {/* Address Rules + Import — Import moved out of the top nav 2026-07-02;
          this section links to the tabs still hosted at /import. */}
      <section className="rounded-lg border border-gray-800 p-6 space-y-3">
        <div>
          <h2 className="text-lg font-semibold">Address Rules &amp; Import</h2>
          <p className="text-gray-400 text-sm mt-1">
            Manage blocked/quarantined shipping addresses and email/CSV import.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <a href="/import?tab=rules" className="bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-300 text-sm px-3 py-1.5 rounded-md">
            Address Rules
          </a>
          <a href="/import?tab=csv" className="bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-300 text-sm px-3 py-1.5 rounded-md">
            CSV Import
          </a>
          <a href="/import?tab=email" className="bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-300 text-sm px-3 py-1.5 rounded-md">
            Gmail Import
          </a>
          <a href="/import?tab=sender" className="bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-300 text-sm px-3 py-1.5 rounded-md">
            Email Routing
          </a>
        </div>
      </section>

      {/* BFMR */}
      <section className="rounded-lg border border-gray-800 p-6 space-y-4">
        <div>
          <h2 className="text-lg font-semibold">BFMR Integration</h2>
          <p className="text-gray-400 text-sm mt-1">
            Connect to BuyForMeRetail to view your tracker, active deals, and shipment insurance.
          </p>
        </div>

        <div className="space-y-1">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <input type="text" className="input" placeholder={maskFor('bfmr_api_key', 'API key')} autoComplete="off" spellCheck={false}
              value={bfmrKey} onChange={e => { setBfmrKey(e.target.value); setBfmrConn('idle'); }} />
            <input type="password" className="input" placeholder={maskFor('bfmr_api_secret', 'API secret')} autoComplete="off"
              value={bfmrSecret} onChange={e => { setBfmrSecret(e.target.value); setBfmrConn('idle'); }} />
          </div>
          {secretNote('bfmr_api_key')}
          {secretNote('bfmr_api_secret')}
          <p className="text-xs text-gray-500">
            Copy both from your BFMR account&apos;s{' '}
            <a href="https://www.bfmr.com/developer-tools" target="_blank" rel="noopener noreferrer" className="underline hover:text-gray-300">API keys page</a>.
            Keep the secret private: anyone with it can act on your account.
          </p>
        </div>

        <div>
          <label className="label">Import orders on or after</label>
          <input type="date" className="input" value={bfmrSyncStart} onChange={e => setBfmrSyncStart(e.target.value)} />
          <p className="text-xs text-gray-500 mt-1">Only orders reserved on or after this date will be imported. Leave blank to import all.</p>
        </div>

        <div className="flex items-center gap-3">
          <button onClick={saveBfmr} disabled={(!bfmrKey.trim() && !isSet('bfmr_api_key')) || (!bfmrSecret.trim() && !isSet('bfmr_api_secret')) || bfmrConn === 'testing'}
            className="bg-blue-600 hover:bg-blue-500 text-white text-sm px-4 py-2 rounded-md transition-colors disabled:opacity-40">
            {bfmrConn === 'testing' ? 'Checking…' : 'Save'}
          </button>
          {bfmrConn === 'ok' && <span className="text-green-400 text-sm">Saved and connected</span>}
          {bfmrConn === 'fail' && <span className="text-red-400 text-sm">Not saved{bfmrConnMsg ? `: ${bfmrConnMsg}` : ''}</span>}
        </div>

        <div className="border-t border-gray-800 pt-4 space-y-2">
          <p className="text-xs text-gray-500 font-medium uppercase tracking-wide">What this enables</p>
          <ul className="text-sm text-gray-400 space-y-1 list-disc list-inside">
            <li>View My Tracker — order numbers, tracking, payment status and amounts</li>
            <li>Browse active deals available to reserve</li>
            <li>File and manage shipment insurance</li>
            <li>Auto-submit tracking numbers when scraped orders arrive (requires website login)</li>
          </ul>
        </div>
      </section>

      {/* Order email inbox */}
      <section className="rounded-lg border border-gray-800 p-6 space-y-4">
        <div>
          <h2 className="text-lg font-semibold">Order Email Inbox</h2>
          <p className="text-gray-400 text-sm mt-1">
            One Gmail account for every tracker user. Send order emails there (or to an alias that forwards there),
            or forward them by hand; <a href="/import?tab=email" className="text-blue-500 hover:underline">Gmail Import</a> reads
            it and moves imported emails to Trash. Each user lists the addresses that are theirs under{' '}
            <a href="/import?tab=sender" className="text-blue-500 hover:underline">Email Routing</a>.
          </p>
        </div>

        <div className="flex gap-2">
          {([['gmail', 'Gmail'], ['cloudflare', 'Cloudflare']] as const).map(([m, label]) => (
            <button key={m} type="button" onClick={() => { setInboxMode(m); setGmailConn('idle'); }}
              className={`text-sm px-3 py-1.5 rounded-md border transition-colors ${inboxMode === m ? 'bg-blue-600 border-blue-600 text-white' : 'bg-gray-800 border-gray-700 text-gray-300 hover:bg-gray-700'}`}>
              {label}
            </button>
          ))}
        </div>

        {inboxMode === 'cloudflare' ? (
          <>
            <div>
              <label className="label">Worker URL</label>
              <input type="url" className="input font-mono" placeholder="https://order-inbox.your-account.workers.dev"
                value={cfUrl} onChange={e => { setCfUrl(e.target.value); setGmailConn('idle'); }} />
            </div>
            <div>
              <label className="label">Pull Token</label>
              <input type="password" className="input font-mono" autoComplete="new-password"
                placeholder={cfConfigured ? 'saved — leave blank to keep' : 'the PULL_TOKEN secret'}
                value={cfToken} onChange={e => { setCfToken(e.target.value); setGmailConn('idle'); }} />
              <p className="text-xs text-gray-500 mt-1">
                Mail sent to per-user addresses on your orders subdomain is stored by the order-inbox worker and pulled from here.
                Stored encrypted; never sent back to the browser.
              </p>
            </div>
          </>
        ) : (
          <>
          <div>
            <label className="label">Inbox Gmail Address</label>
            <input type="email" className="input" placeholder="orders@gmail.com"
              value={gmailAddress} onChange={e => { setGmailAddress(e.target.value); setGmailConn('idle'); }} />
          </div>
          <div>
            <label className="label">App Password</label>
            <input type="password" className="input font-mono" autoComplete="new-password"
              placeholder={gmailConfigured ? 'saved — leave blank to keep' : 'xxxx xxxx xxxx xxxx'}
              value={gmailPassword} onChange={e => { setGmailPassword(e.target.value); setGmailConn('idle'); }} />
            <p className="text-xs text-gray-500 mt-1">
              Generate at{' '}
              <a href="https://myaccount.google.com/apppasswords" target="_blank" rel="noreferrer" className="text-blue-500 hover:underline">
                myaccount.google.com/apppasswords
              </a>
              {' '}— needs 2-Step Verification on that Google account. Stored encrypted; never sent back to the browser.
            </p>
          </div>
          </>
        )}

        <div className="flex flex-wrap items-center gap-3">
          <button onClick={saveGmail} className="bg-blue-600 hover:bg-blue-500 text-white text-sm px-4 py-2 rounded-md transition-colors">
            {gmailSaved ? 'Saved!' : 'Save'}
          </button>
          <button onClick={testGmail} disabled={!inboxReady || gmailConn === 'testing'}
            className="bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-300 text-sm px-4 py-2 rounded-md transition-colors disabled:opacity-40">
            {gmailConn === 'testing' ? 'Connecting…' : 'Test Connection'}
          </button>
          {gmailConn === 'ok' && <span className="text-green-400 text-sm">Connected</span>}
          {gmailConn === 'fail' && <span className="text-red-400 text-sm">Failed{gmailConnMsg ? `: ${gmailConnMsg}` : ' — check the credentials'}</span>}
          {gmailSaveErr && <span className="text-red-400 text-sm">{gmailSaveErr}</span>}
        </div>

        <div className="border-t border-gray-800 pt-4 space-y-2">
          <p className="text-xs text-gray-500 font-medium uppercase tracking-wide">What this enables</p>
          <ul className="text-sm text-gray-400 space-y-1 list-disc list-inside">
            <li>Amazon, Walmart, Costco and BuyingGroup order, shipping, delivery and cancellation emails</li>
            <li>Order number, cost, item, ship-to address and tracking filled in from the email</li>
            <li>Emails go to the user whose address they were sent to or forwarded from</li>
          </ul>
        </div>
      </section>

      {/* BuyingGroup */}
      <section className="rounded-lg border border-gray-800 p-6 space-y-4">
        <div>
          <h2 className="text-lg font-semibold">BuyingGroup Integration</h2>
          <p className="text-gray-400 text-sm mt-1">
            Connect to BuyingGroup.com to view your receipts and browse active deals.
            Uses your BuyingGroup.com login credentials.
          </p>
        </div>

        <div>
          <label className="label">Email</label>
          <input type="email" className="input" placeholder="you@example.com"
            value={bgEmail} onChange={e => { setBgEmail(e.target.value); setBgConn('idle'); }} />
        </div>
        <div>
          <label className="label">Password</label>
          <input type="password" className="input" placeholder={maskFor('bg_password', 'Your BuyingGroup.com password')} autoComplete="new-password"
            value={bgPassword} onChange={e => { setBgPassword(e.target.value); setBgConn('idle'); }} />
          {secretNote('bg_password')}
        </div>

        <div className="space-y-2">
          <label className="label">Session</label>
          {bgSession && (
            <p className={`text-sm ${bgSession.state === 'expired' ? 'text-red-400' : bgSession.state === 'ok' ? 'text-green-400' : 'text-gray-400'}`}>
              {bgSession.state === 'ok' && (bgSession.refreshExpiresAt ? `Logged in, renews itself (current session good until ${new Date(bgSession.refreshExpiresAt).toLocaleString()})` : 'Logged in, renews itself')}
              {bgSession.state === 'expired' && `Expired${bgSession.expiredAt ? ` (${new Date(bgSession.expiredAt).toLocaleString()})` : ''}. Sign in at buyinggroup.com in the browser with the extension (2.3.10 or newer) and it picks the session up.`}
              {bgSession.state === 'none' && 'No session yet. Test the connection, or sign in at buyinggroup.com in the browser with the extension (2.3.10 or newer).'}
            </p>
          )}
          <p className="text-xs text-gray-500">
            Without the extension, paste a session: log in at buyinggroup.com in this browser, open the browser console (F12, Console), run{' '}
            <code className="text-gray-300">copy(localStorage.refresh_token)</code>, then paste it here.
          </p>
          <div className="flex gap-2">
            <input type="password" className="input flex-1" placeholder="Paste the session token"
              value={bgPaste} onChange={e => { setBgPaste(e.target.value); setBgPasteMsg(null); }} />
            <button type="button" className="btn-secondary" disabled={!bgPaste.trim()} onClick={pasteBgSession}>Save session</button>
          </div>
          {bgPasteMsg && <p className={`text-sm ${bgPasteMsg.ok ? 'text-green-400' : 'text-red-400'}`}>{bgPasteMsg.text}</p>}
        </div>

        <div>
          <label className="label">Import receipts on or after</label>
          <input type="date" className="input" value={bgSyncStart} onChange={e => setBgSyncStart(e.target.value)} />
          <p className="text-xs text-gray-500 mt-1">Only receipts submitted on or after this date will be synced. Leave blank to sync all.</p>
        </div>

        <label className="flex items-center gap-2 text-sm text-gray-300">
          <input type="checkbox" checked={cancelReduce} disabled={cancelReduceState === 'saving'} onChange={e => toggleCancelReduce(e.target.checked)} />
          When an order cancels, lower the BuyingGroup commitment, and cancel a whole BFMR reservation on a partial cancel (off until you turn it on; the cancel alert says what it would do while off)
          {cancelReduceState === 'saved' && <span className="text-xs text-emerald-400">Saved</span>}
          {cancelReduceState === 'error' && <span className="text-xs text-red-400">Not saved, try again</span>}
        </label>

        <label className="flex items-center gap-2 text-sm text-gray-300">
          <input type="checkbox" checked={autoRelease} disabled={autoReleaseState === 'saving'} onChange={e => toggleAutoRelease(e.target.checked)} />
          Release unlinked BG commitment units before the edit window closes
          {autoReleaseState === 'saved' && <span className="text-xs text-emerald-400">Saved</span>}
          {autoReleaseState === 'error' && <span className="text-xs text-red-400">Not saved, try again</span>}
        </label>

        <div>
          <label className="label">BG edit window (hours after the commitment is set)</label>
          <input type="number" min={1} max={720} step={1} className="input" value={editWindow}
            onChange={e => setEditWindow(e.target.value)} onBlur={saveEditWindow} />
          {editWindowState === 'saved' && <span className="text-xs text-emerald-400">Saved</span>}
          {editWindowState === 'error' && <span className="text-xs text-red-400">Not saved, try again</span>}
        </div>

        <div className="flex items-center gap-3">
          <button onClick={saveBg} className="bg-blue-600 hover:bg-blue-500 text-white text-sm px-4 py-2 rounded-md transition-colors">
            {bgSaved ? 'Saved!' : 'Save'}
          </button>
          <button onClick={testBg} disabled={!bgEmail || (!bgPassword && !isSet('bg_password')) || bgConn === 'testing'}
            className="bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-300 text-sm px-4 py-2 rounded-md transition-colors disabled:opacity-40">
            {bgConn === 'testing' ? 'Connecting…' : 'Test Connection'}
          </button>
          {bgConn === 'ok' && <span className="text-green-400 text-sm">Connected</span>}
          {bgConn === 'fail' && <span className="text-red-400 text-sm">Failed{bgConnMsg ? `: ${bgConnMsg}` : ' — check email and password'}</span>}
        </div>

        <div className="border-t border-gray-800 pt-4 space-y-2">
          <p className="text-xs text-gray-500 font-medium uppercase tracking-wide">What this enables</p>
          <ul className="text-sm text-gray-400 space-y-1 list-disc list-inside">
            <li>View receipts — order numbers, tracking, payout amounts and dates</li>
            <li>Browse active deals with cashback spread calculator</li>
          </ul>
        </div>
      </section>

      {/* BigSky */}
      <section className="rounded-lg border border-gray-800 p-6 space-y-4">
        <div>
          <h2 className="text-lg font-semibold">BigSkyBuyers Integration</h2>
          <p className="text-gray-400 text-sm mt-1">
            Sign in with your BigSky email and the one-time code they email you.
            The tracker captures your session automatically — no more copying cookies from DevTools.
          </p>
        </div>

        {/* Session status */}
        {bigskyNeedsLogin === 'dead' ? (
          <div className="rounded-md border border-red-800 bg-red-950/40 px-4 py-2 text-sm text-red-300">
            ⚠ BigSky session is invalid — sign in again below to keep tracking submission working.
          </div>
        ) : bigskyExpires && (() => {
          const ms = Date.parse(bigskyExpires) - Date.now();
          if (isNaN(ms)) return null;
          const days = Math.round(ms / (24 * 60 * 60 * 1000));
          if (ms <= 0) return (
            <div className="rounded-md border border-red-800 bg-red-950/40 px-4 py-2 text-sm text-red-300">
              ⚠ BigSky session expired — sign in again below.
            </div>
          );
          const cls = days <= 2 ? 'border-yellow-800 bg-yellow-950/40 text-yellow-300' : 'border-gray-800 bg-gray-900/40 text-gray-400';
          return (
            <div className={`rounded-md border px-4 py-2 text-sm ${cls}`}>
              Session valid — expires {new Date(bigskyExpires).toLocaleDateString()} (~{days} day{days === 1 ? '' : 's'}).
            </div>
          );
        })()}

        {/* Email-OTP sign-in */}
        <div className="space-y-3 rounded-md border border-gray-800 bg-gray-900/40 p-4">
          <div>
            <label className="label">BigSky Email</label>
            <input type="email" className="input" placeholder="you@example.com"
              value={bigskyEmail} onChange={e => setBigskyEmail(e.target.value)} />
          </div>
          {!bigskyOtpSent ? (
            <button onClick={sendBigskyOtp} disabled={bigskyAuthBusy || !bigskyEmail.trim()}
              className="bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-sm px-4 py-2 rounded-md transition-colors">
              {bigskyAuthBusy ? 'Sending…' : 'Send Login Code'}
            </button>
          ) : (
            <div className="space-y-3">
              <div>
                <label className="label">Login Code</label>
                <input type="text" inputMode="numeric" autoComplete="one-time-code"
                  className="input font-mono tracking-widest" placeholder="6-digit code"
                  value={bigskyOtp} onChange={e => setBigskyOtp(e.target.value)} />
              </div>
              <div className="flex items-center gap-2">
                <button onClick={verifyBigskyOtp} disabled={bigskyAuthBusy || !bigskyOtp.trim()}
                  className="bg-green-700 hover:bg-green-600 disabled:opacity-50 text-white text-sm px-4 py-2 rounded-md transition-colors">
                  {bigskyAuthBusy ? 'Verifying…' : 'Verify & Save'}
                </button>
                <button onClick={sendBigskyOtp} disabled={bigskyAuthBusy}
                  className="text-gray-400 hover:text-gray-200 text-sm px-2 py-2 transition-colors">
                  Resend
                </button>
              </div>
            </div>
          )}
          {bigskyAuthMsg && <p className="text-xs text-gray-400">{bigskyAuthMsg}</p>}
        </div>

        {/* Manual cookie fallback */}
        <details className="text-sm">
          <summary className="text-gray-400 cursor-pointer hover:text-gray-200">Advanced: paste session cookie manually</summary>
          <div className="mt-3 space-y-2">
            <p className="text-gray-500 text-xs">
              Fallback if the code sign-in ever fails (e.g. BigSky adds a captcha to the login API).
              Chrome DevTools → Application → Cookies → bigskybuyers.com.
            </p>
            <input type="password" className="input font-mono text-xs" placeholder={maskFor('bigsky_cookie', 'Paste cookie string here')}
              value={bigskyCookie} onChange={e => setBigskyCookie(e.target.value)} />
            {secretNote('bigsky_cookie')}
            <button onClick={saveBigsky} className="bg-blue-600 hover:bg-blue-500 text-white text-sm px-4 py-2 rounded-md transition-colors">
              {bigskySaved ? 'Saved!' : 'Save Cookie'}
            </button>
          </div>
        </details>
        <div className="border-t border-gray-800 pt-4 space-y-2">
          <p className="text-xs text-gray-500 font-medium uppercase tracking-wide">What this enables</p>
          <ul className="text-sm text-gray-400 space-y-1 list-disc list-inside">
            <li>Submit tracking numbers to BigSkyBuyers from the Orders page</li>
          </ul>
        </div>
      </section>

      {/* CardCenter */}
      <section className="rounded-lg border border-gray-800 p-6 space-y-4">
        <div>
          <h2 className="text-lg font-semibold">CardCenter Integration</h2>
          <p className="text-gray-400 text-sm mt-1">
            Submit gift cards to CardCenter (cardcenter.cc) directly from the order detail page.
            Uses your CardCenter login credentials.
          </p>
        </div>
        <div>
          <label className="label">Email</label>
          <input type="email" className="input" placeholder="you@example.com"
            value={ccEmail} onChange={e => { setCcEmail(e.target.value); setCcConn('idle'); }} />
        </div>
        <div>
          <label className="label">Password</label>
          <input type="password" className="input" placeholder={maskFor('cc_password', 'Your CardCenter password')} autoComplete="new-password"
            value={ccPassword} onChange={e => { setCcPassword(e.target.value); setCcConn('idle'); }} />
          {secretNote('cc_password')}
        </div>
        <label className="flex items-center gap-2 text-sm text-gray-300">
          <input type="checkbox" checked={ccSendImages} disabled={ccSendImagesState === 'saving'} onChange={e => toggleCcSendImages(e.target.checked)} />
          Send gift card photos and receipts to CardCenter after submitting, and hourly for past cards (off until you turn it on; check the preview below first)
          {ccSendImagesState === 'saved' && <span className="text-xs text-emerald-400">Saved</span>}
          {ccSendImagesState === 'error' && <span className="text-xs text-red-400">Not saved, try again</span>}
        </label>
        <div className="text-xs text-gray-400 space-y-1">
          <p>
            {backfill
              ? `Past cards waiting: ${backfill.cards} card(s) / ${backfill.photos} photo(s) / ${backfill.receipts} receipt(s) in ${backfill.reservations} reservation(s)`
                + (backfill.ambiguous ? `, ${backfill.ambiguous} photo(s) could not be matched` : '')
              : 'Checking past cards…'}
          </p>
          <button onClick={sendBackfill} disabled={backfillBusy || !backfill?.reservations}
            className="bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-300 text-xs px-3 py-1.5 rounded-md disabled:opacity-40">
            {backfillBusy ? 'Sending…' : 'Send now'}
          </button>
          {backfillMsg && <span className="ml-2">{backfillMsg}</span>}
        </div>
        <div className="flex items-center gap-3">
          <button onClick={saveCc} className="bg-blue-600 hover:bg-blue-500 text-white text-sm px-4 py-2 rounded-md transition-colors">
            {ccSaved ? 'Saved!' : 'Save'}
          </button>
          <button onClick={testCc} disabled={!ccEmail || (!ccPassword && !isSet('cc_password')) || ccConn === 'testing'}
            className="bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-300 text-sm px-4 py-2 rounded-md transition-colors disabled:opacity-40">
            {ccConn === 'testing' ? 'Testing…' : 'Test Connection'}
          </button>
          {ccConn === 'ok' && <span className="text-green-400 text-sm">Connected</span>}
          {ccConn === 'fail' && <span className="text-red-400 text-sm">Failed{ccConnMsg ? `: ${ccConnMsg}` : ' — check email and password'}</span>}
        </div>
        <div className="border-t border-gray-800 pt-4 space-y-2">
          <p className="text-xs text-gray-500 font-medium uppercase tracking-wide">What this enables</p>
          <ul className="text-sm text-gray-400 space-y-1 list-disc list-inside">
            <li>Submit gift cards to CardCenter from the order detail page with one click</li>
            <li>Tracks which cards have already been submitted to avoid duplicates</li>
          </ul>
        </div>
      </section>

      <PhoneUploads />

      {/* Pushover */}
      <section className="rounded-lg border border-gray-800 p-6 space-y-4">
        <div>
          <h2 className="text-lg font-semibold">Costco Executive Reward</h2>
          <p className="text-gray-400 text-sm mt-1">
            The reward percent on Costco orders, figured on the order&apos;s purchase price. It counts
            as a credit in profit, like card cashback. 0 turns it off. Saving re-figures every Costco order except ones
            with a typed reward.
          </p>
        </div>
        <div className="flex items-end gap-3">
          <div>
            <label className="label">Reward %</label>
            <input type="text" inputMode="decimal" className="input w-28" value={costcoRate}
              onChange={e => setCostcoRate(e.target.value.replace(/[^0-9.]/g, ''))} />
          </div>
          <button onClick={saveCostcoRate} disabled={costcoRateSaved === 'saving'}
            className="bg-blue-600 hover:bg-blue-500 text-white text-sm px-4 py-2 rounded-md transition-colors disabled:opacity-40">
            {costcoRateSaved === 'saving' ? 'Saving…' : costcoRateSaved === 'saved' ? 'Saved!' : 'Save'}
          </button>
          {costcoRateSaved === 'fail' && <span className="text-red-400 text-sm">Not saved</span>}
        </div>
      </section>

      <section className="rounded-lg border border-gray-800 p-6 space-y-4">
        <div>
          <h2 className="text-lg font-semibold">Costco Auto-Sync</h2>
          <p className="text-gray-400 text-sm mt-1">
            The browser extension syncs Costco orders by itself, at most once in this many hours, at a
            random minute. It opens its own background tab and needs you signed in to costco.com in
            that browser. Chrome and Brave only; Firefox does not run it. If it finds a sign-in page it stops and tries once a day. 0 turns it off.
          </p>
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <label className="label">Hours between syncs</label>
            <input type="text" inputMode="numeric" className="input w-28" value={costcoHours}
              onChange={e => setCostcoHours(e.target.value.replace(/[^0-9]/g, ''))} />
          </div>
          <button onClick={saveCostcoHours} disabled={costcoHoursSaved === 'saving'}
            className="bg-blue-600 hover:bg-blue-500 text-white text-sm px-4 py-2 rounded-md transition-colors disabled:opacity-40">
            {costcoHoursSaved === 'saving' ? 'Saving…' : costcoHoursSaved === 'saved' ? 'Saved!' : 'Save'}
          </button>
          {costcoHoursSaved === 'fail' && <span className="text-red-400 text-sm">Not saved</span>}
        </div>
        {costcoAuto && (
          <p className={`text-sm ${costcoAuto.signInNeeded ? 'text-yellow-300' : 'text-gray-400'}`}>
            {costcoAutoSyncLine(costcoAuto)}
          </p>
        )}
      </section>

      <section className="rounded-lg border border-gray-800 p-6 space-y-4">
        <div>
          <h2 className="text-lg font-semibold">Costco eGift delivery email</h2>
          <p className="text-gray-400 text-sm mt-1">
            The address Costco eGifts are sent to. The delivery site asks for it before it shows the cards;
            an address saved on an order is used first, this one otherwise. Only a masked form is ever shown here.
          </p>
        </div>
        <div className="flex flex-col sm:flex-row sm:items-end gap-3">
          <div className="flex-1 min-w-0">
            <label className="label">Default email{egiftMasked ? ` (saved: ${egiftMasked})` : ''}</label>
            <input type="email" autoComplete="off" className="input w-full" value={egiftEmail}
              placeholder={egiftMasked ? 'Type a new address to replace it' : 'name@example.com'}
              onChange={e => setEgiftEmail(e.target.value)} />
          </div>
          <div className="flex items-center gap-3">
            <button onClick={() => saveEgiftEmail(false)} disabled={egiftSaved === 'saving' || !egiftEmail.trim()}
              className="bg-blue-600 hover:bg-blue-500 text-white text-sm px-4 py-2 rounded-md transition-colors disabled:opacity-40">
              {egiftSaved === 'saving' ? 'Saving…' : egiftSaved === 'saved' ? 'Saved!' : 'Save'}
            </button>
            {egiftMasked && (
              <button onClick={() => saveEgiftEmail(true)} disabled={egiftSaved === 'saving'}
                className="text-sm text-gray-400 hover:text-red-400 underline disabled:opacity-40">Clear</button>
            )}
          </div>
        </div>
        {egiftSaved === 'fail' && <p className="text-red-400 text-sm">Not saved (check the address)</p>}
      </section>

      <AlertHealthPanel />

      <section className="rounded-lg border border-gray-800 p-6 space-y-4">
        <div>
          <h2 className="text-lg font-semibold">Pushover Notifications</h2>
          <p className="text-gray-400 text-sm mt-1">
            Your phone gets the alerts below. Get your User Key and App Token from{' '}
            <span className="text-gray-300">pushover.net</span>.
          </p>
        </div>
        <div>
          <label className="label">User Key</label>
          <input type="password" className="input font-mono text-xs" placeholder="Your Pushover user key"
            value={pushoverUserKey} onChange={e => { setPushoverUserKey(e.target.value); setPushoverConn('idle'); }} />
        </div>
        <div>
          <label className="label">App Token</label>
          <input type="password" className="input font-mono text-xs" placeholder={maskFor('pushover_app_token', 'Your Pushover app/API token')} autoComplete="new-password"
            value={pushoverAppToken} onChange={e => { setPushoverAppToken(e.target.value); setPushoverConn('idle'); }} />
          {secretNote('pushover_app_token')}
        </div>
        <div className="flex items-center gap-3">
          <button onClick={savePushover} className="bg-blue-600 hover:bg-blue-500 text-white text-sm px-4 py-2 rounded-md transition-colors">
            {pushoverSaved ? 'Saved!' : 'Save'}
          </button>
          <button onClick={testPushover} disabled={!pushoverUserKey || (!pushoverAppToken && !isSet('pushover_app_token')) || pushoverConn === 'testing'}
            className="bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-300 text-sm px-4 py-2 rounded-md transition-colors disabled:opacity-40">
            {pushoverConn === 'testing' ? 'Sending…' : 'Send Test'}
          </button>
          {pushoverConn === 'ok' && <span className="text-green-400 text-sm">Notification sent</span>}
          {pushoverConn === 'fail' && <span className="text-red-400 text-sm">Failed{pushoverConnMsg ? `: ${pushoverConnMsg}` : ''}</span>}
        </div>
        <div className="border-t border-gray-800 pt-4 space-y-2">
          <p className="text-xs text-gray-500 font-medium uppercase tracking-wide">What this enables</p>
          <ul className="text-sm text-gray-400 space-y-1 list-disc list-inside">
            <li>Money missing: new amounts owed to you, claim windows closing, and a weekly total</li>
            <li>Push notifications when the BFMR deal watcher successfully reserves a slot</li>
            <li>Alerts if the watcher encounters an error</li>
          </ul>
        </div>
      </section>

      <section className="rounded-lg border border-gray-800 p-6 space-y-3">
        <h2 className="text-lg font-semibold">Deal flags</h2>
        <p className="text-gray-400 text-sm">
          Flag a deal when another group pays more per unit for the same product (matched by UPC or exact model). Flag only when the difference is more than:
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-gray-400 text-sm">$</span>
          <input type="number" min="0" step="0.25" className="input w-24" value={crossThreshold}
            onChange={e => setCrossThreshold(e.target.value)}
            onBlur={() => saveCrossThreshold(crossThreshold)} />
          <span className="text-gray-500 text-xs">per unit (default 1). Results are cached for about 10 minutes.</span>
        </div>
      </section>

      {/* Portal Rates — hidden per #61. The data + APIs are still in
          place, but the settings UI got too long. Re-enable by flipping
          SHOW_PORTAL_RATES if/when we use this again. */}
      {false && (
      <section className="rounded-lg border border-gray-800 p-6 space-y-4">
        <div>
          <h2 className="text-lg font-semibold">Portal Cashback Rates</h2>
          <p className="text-gray-400 text-sm mt-1">
            Configure cashback rates and exclusions per merchant. Shown inline on the BFMR Deals page.
            Use <span className="text-gray-300">Excluded</span> as the rate for brands or categories that don't earn.
          </p>
        </div>

        {portalRates.length > 0 && (
          <div className="rounded-lg border border-gray-800 overflow-hidden">
            <table className="w-full text-sm">
              <thead className="bg-gray-900 text-gray-400 text-xs uppercase">
                <tr>
                  <th className="px-3 py-2 text-left">Merchant</th>
                  <th className="px-3 py-2 text-left">Category / Note</th>
                  <th className="px-3 py-2 text-left">Portal</th>
                  <th className="px-3 py-2 text-right">Rate</th>
                  <th className="px-3 py-2 w-8"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-800">
                {portalRates.map(r => (
                  <tr key={r.id} className="hover:bg-gray-900/40">
                    <td className="px-3 py-2 text-gray-200">{r.merchant}</td>
                    <td className="px-3 py-2 text-gray-500">{r.category ?? <span className="text-gray-700">—</span>}</td>
                    <td className="px-3 py-2 text-gray-300">{r.portal}</td>
                    <td className={`px-3 py-2 text-right font-mono text-xs font-medium ${r.rate.toLowerCase() === 'excluded' ? 'text-red-400' : 'text-green-400'}`}>
                      {r.rate}
                    </td>
                    <td className="px-3 py-2 text-right">
                      <button onClick={() => deletePortalRate(r.id)} className="text-gray-600 hover:text-red-400 transition-colors text-xs">×</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          <input type="text" className="input" placeholder="Merchant (e.g. Walmart)"
            value={prMerchant} onChange={e => setPrMerchant(e.target.value)} />
          <input type="text" className="input" placeholder="Category (optional)"
            value={prCategory} onChange={e => setPrCategory(e.target.value)} />
          <input type="text" className="input" placeholder="Portal (e.g. TopCashback)"
            value={prPortal} onChange={e => setPrPortal(e.target.value)} />
          <input type="text" className="input" placeholder="Rate (e.g. 3% or Excluded)"
            value={prRate} onChange={e => setPrRate(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && addPortalRate()} />
          <input type="url" className="input col-span-2 sm:col-span-4" placeholder="Portal store page for this merchant (optional, opens from the /go page)"
            value={prClickUrl} onChange={e => setPrClickUrl(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && addPortalRate()} />
        </div>
        <div className="flex items-center gap-3">
          <button
            onClick={addPortalRate}
            disabled={prAdding || !prMerchant.trim() || !prPortal.trim() || !prRate.trim()}
            className="bg-gray-700 hover:bg-gray-600 disabled:opacity-40 text-white text-sm px-4 py-2 rounded-md transition-colors"
          >
            {prAdding ? 'Adding…' : 'Add Rate'}
          </button>
          {prError && <span className="text-red-400 text-xs">{prError}</span>}
        </div>

        {/* Ignored portals */}
        {(() => {
          const knownPortals = [...new Set(portalRates.map(r => r.portal))].sort();
          if (!knownPortals.length) return null;
          return (
            <div className="border-t border-gray-800 pt-4 space-y-2">
              <p className="text-xs text-gray-500 font-medium uppercase tracking-wide">Hide portals from popup</p>
              <p className="text-xs text-gray-600">Ignored portals are hidden from the rate popup on the Deals page. United CC variants are always hidden.</p>
              <div className="flex flex-wrap gap-2">
                {knownPortals.map(portal => {
                  const ignored = ignoredPortals.includes(portal);
                  return (
                    <button
                      key={portal}
                      onClick={() => toggleIgnoredPortal(portal)}
                      className={`text-xs px-2.5 py-1 rounded border transition-colors ${
                        ignored
                          ? 'border-red-800 bg-red-900/30 text-red-400 line-through'
                          : 'border-gray-700 bg-gray-800 text-gray-300 hover:border-gray-600'
                      }`}
                    >
                      {portal}
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })()}
      </section>
      )}

      {/* No SYNC_BFMR button here: BFMR's sidecar sync is queued by "Resync
          Groups" on the Orders page, which also reports its outcome (incl.
          the log-in-again link). A second button for the same command would
          be a duplicate with less feedback. */}
      {/* Sync Commands: each one is queued for the worker that owns it
          (Amazon and Costco: the browser extension; the rest: the headless
          sidecar). See syncPlatform() in app/orders/page.tsx for the same
          targeting. */}
      <section className="rounded-lg border border-gray-800 p-6 space-y-4">
        <div>
          <h2 className="text-lg font-semibold">Sync Commands</h2>
          <p className="text-gray-400 text-sm mt-1">
            Queue a sync. Amazon and Costco run in your browser through the extension (the browser must be open and signed in); the others run on the server. Pending commands are picked up automatically.
          </p>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
          {(['SYNC_AMAZON', 'SYNC_WALMART', 'SYNC_COSTCO', 'SYNC_BIGSKY', 'SCRAPE_CBM'] as const).map(type => {
            const labels: Record<string, string> = {
              SYNC_AMAZON: 'Sync Amazon',
              SYNC_WALMART: 'Sync Walmart',
              SYNC_COSTCO: 'Sync Costco',
              SYNC_BIGSKY: 'Sync BigSky',
              SCRAPE_CBM: 'Refresh CBM Rates',
            };
            const msg = extCmdMsg[type];
            return (
              <button key={type} onClick={() => queueExtCmd(type)}
                className="bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-200 text-sm px-4 py-2 rounded-md transition-colors text-left">
                <span className="block">{labels[type]}</span>
                {msg && <span className="text-xs text-blue-400">{msg}</span>}
              </button>
            );
          })}
        </div>
        {extCmds.length > 0 && (
          <div className="rounded-lg border border-gray-800 overflow-hidden">
            <div className="flex items-center justify-between px-4 py-2 bg-gray-900">
              <span className="text-xs text-gray-500 uppercase tracking-wide">Recent commands</span>
              <button onClick={loadExtCmds} className="text-xs text-gray-600 hover:text-gray-400 transition-colors">↺ Refresh</button>
            </div>
            <table className="w-full text-xs">
              <tbody className="divide-y divide-gray-800">
                {extCmds.map(cmd => {
                  const statusCls = cmd.status === 'done' ? 'text-green-400' : cmd.status === 'failed' ? 'text-red-400' : cmd.status === 'running' ? 'text-blue-400' : 'text-yellow-400';
                  const label = cmd.type.replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, c => c.toUpperCase());
                  const ago = Math.round((Date.now() - new Date(cmd.createdAt).getTime()) / 1000);
                  const agoStr = ago < 60 ? `${ago}s ago` : ago < 3600 ? `${Math.round(ago / 60)}m ago` : `${Math.round(ago / 3600)}h ago`;
                  return (
                    <tr key={cmd.id} className="hover:bg-gray-900/40">
                      <td className="px-4 py-2 text-gray-300 font-medium">{label}</td>
                      <td className={`px-4 py-2 ${statusCls}`}>{cmd.status}</td>
                      <td className="px-4 py-2 text-gray-600">{cmd.claimedBy ?? '—'}</td>
                      <td className="px-4 py-2 text-gray-500 max-w-xs truncate">{cmd.result ?? ''}</td>
                      <td className="px-4 py-2 text-gray-600 text-right whitespace-nowrap">{agoStr}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <p className="text-xs text-gray-600">
          Extension must be installed and configured with this tracker&apos;s URL.
        </p>
      </section>

      {/* Headless sidecar VNC */}
      <section className="rounded-lg border border-gray-800 p-6 space-y-4">
        <div>
          <h2 className="text-lg font-semibold">Sidecar VNC Access</h2>
          <p className="text-gray-400 text-sm mt-1">
            Set your own password to connect to the headless browser sidecar over VNC
            (e.g. for one-time interactive logins). Each user sets their own password;
            any configured password can connect to the shared automation display.
          </p>
        </div>
        {!vncPassword && !isSet('vnc_password') && (
          <p className="text-amber-400 text-xs bg-amber-950/30 border border-amber-900/50 rounded px-3 py-2">
            You haven&apos;t set a sidecar password yet — set one below (6+ characters),
            click Save, then use the Connect link below. It opens in your browser —
            no VNC app needed.
          </p>
        )}
        <div className="flex items-center gap-2">
          <input
            type="password"
            placeholder={maskFor('vnc_password', 'VNC password')}
            value={vncPassword}
            onChange={e => setVncPassword(e.target.value)}
            className="bg-gray-800 border border-gray-700 rounded px-3 py-1.5 text-sm text-white flex-1 max-w-xs focus:outline-none focus:border-blue-500"
          />
          <button onClick={saveVnc} disabled={vncPassword.length < 6}
            className="bg-blue-600 hover:bg-blue-500 disabled:opacity-40 disabled:cursor-not-allowed text-white text-sm px-4 py-1.5 rounded transition-colors">
            Save
          </button>
          {vncSaved && <span className="text-xs text-emerald-400">Saved</span>}
        </div>
        {vncPassword.length > 0 && vncPassword.length < 6 && (
          <p className="text-red-400 text-xs">
            Needs 6+ characters — shorter passwords save but are silently rejected by VNC auth,
            leaving the old password active with no visible error.
          </p>
        )}
        {sidecarInfo && (
          <div className="flex items-center gap-2 text-sm">
            <a
              href={sidecarInfo.novncUrl || `/vnc/vnc.html?autoconnect=true&resize=scale`}
              target="_blank"
              rel="noopener noreferrer"
              className="bg-blue-600 hover:bg-blue-500 text-white px-4 py-1.5 rounded transition-colors"
            >
              Connect (opens in browser)
            </a>
            <a
              href={`vnc://${typeof window !== 'undefined' ? window.location.hostname : ''}:${sidecarInfo.port}`}
              className="text-gray-400 hover:text-white text-xs underline"
            >
              or open in a native VNC client
            </a>
          </div>
        )}
      </section>

      <MoneyTabs />

      {/* Users */}
      <section className="rounded-lg border border-gray-800 p-6 space-y-4">
        <div>
          <h2 className="text-lg font-semibold">Users</h2>
          <p className="text-gray-400 text-sm mt-1">
            Each user has their own orders, settings, and API credentials. Buyers are shared.
          </p>
        </div>

        {users.length > 0 && (
          <div className="rounded-lg border border-gray-800 overflow-hidden">
            <table className="w-full text-sm">
              <thead className="bg-gray-900 text-gray-400 text-xs uppercase">
                <tr>
                  <th className="px-4 py-2 text-left">Name</th>
                  <th className="px-4 py-2 text-right">Orders</th>
                  <th className="px-4 py-2 w-10"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-800">
                {users.map(u => (
                  <tr key={u.id} className="hover:bg-gray-900/40">
                    <td className="px-4 py-2 text-gray-200">{u.name}</td>
                    <td className="px-4 py-2 text-right text-gray-400">{u._count.orders}</td>
                    <td className="px-4 py-2 text-right">
                      <button
                        onClick={() => removeUser(u.id)}
                        className="text-gray-600 hover:text-red-400 transition-colors text-xs"
                      >
                        Remove
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div className="flex gap-2 items-end">
          <div className="flex-1">
            <label className="label">Add user</label>
            <input
              type="text"
              value={newUserName}
              onChange={e => setNewUserName(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && addUser()}
              className="input w-full"
              placeholder="Name"
            />
          </div>
          <button
            onClick={addUser}
            disabled={!newUserName.trim()}
            className="bg-gray-700 hover:bg-gray-600 disabled:opacity-40 text-white text-sm px-4 py-2 rounded-md transition-colors"
          >
            Add
          </button>
        </div>
        {userError && <p className="text-red-400 text-sm">{userError}</p>}
      </section>

      {/* Danger zone */}
      <section className="rounded-lg border border-red-900/50 p-6 space-y-4">
        <div>
          <h2 className="text-lg font-semibold text-red-400">Danger Zone</h2>
          <p className="text-gray-400 text-sm mt-1">These actions are permanent and cannot be undone.</p>
        </div>
        <div className="flex items-center justify-between">
          <div>
            <p className="text-sm font-medium text-gray-200">Delete all orders</p>
            <p className="text-xs text-gray-500 mt-0.5">Permanently removes all your orders from the database.</p>
          </div>
          {!deleteConfirm ? (
            <button
              onClick={() => setDeleteConfirm(true)}
              className="bg-gray-800 hover:bg-red-900/60 border border-red-900/50 text-red-400 text-sm px-4 py-2 rounded-md transition-colors"
            >
              Delete All Orders
            </button>
          ) : (
            <div className="flex items-center gap-2">
              <span className="text-sm text-red-400">Are you sure?</span>
              <button
                onClick={deleteAllOrders}
                disabled={deleting}
                className="bg-red-700 hover:bg-red-600 disabled:opacity-50 text-white text-sm px-4 py-2 rounded-md transition-colors"
              >
                {deleting ? 'Deleting…' : 'Yes, delete all'}
              </button>
              <button
                onClick={() => setDeleteConfirm(false)}
                className="text-gray-400 hover:text-white text-sm px-3 py-2 rounded-md transition-colors"
              >
                Cancel
              </button>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
