import React, { useEffect, useRef, useState } from 'react';

export interface AuthAdminInfo {
  adminId: string;
  name: string;
  username: string;
  isSuper: boolean;
  permissions: Record<string, boolean>;
}

interface AuthGateProps {
  authChecked: boolean;
  authenticated: boolean;
  needsBootstrap: boolean;
  miniAppDenied?: {
    denied: boolean;
    message: string;
    telegramUserId?: string;
  } | null;
  skipLoading?: boolean;
  accentColors?: [string, string];
  onAuthSuccess: (admin: AuthAdminInfo, remember: boolean, sessionToken?: string) => void;
  onGateDismissed: () => void;
}

const clamp = (x: number, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const seg = (ms: number, a: number, b: number) => clamp((ms - a) / (b - a));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const eo3 = (t: number) => 1 - Math.pow(1 - t, 3);
const eio = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const bump = (ms: number, a: number, b: number, c: number) =>
  ms < a || ms > c ? 0 : ms < b ? (ms - a) / (b - a) : 1 - (ms - b) / (c - b);

const T_SHOT = 3300;
const T_SWITCH = 3380;
const T_END = 4450;
const AIM_UP = 5;

function lensD(ot: number, ob: number): string {
  const W = 59;
  const sl = 15;
  return `M${-W},${-sl}Q-6,${-ot * 54} ${W},${sl}Q6,${ob * 58} ${-W},${-sl}Z`;
}

function readStoredAccentPair(): [string, string] | null {
  try {
    const raw = localStorage.getItem('theme_accents');
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') {
        return [parsed[0], parsed[1]];
      }
    }
  } catch {}
  return null;
}

export default function AuthGate({
  authChecked,
  authenticated,
  needsBootstrap,
  miniAppDenied = null,
  skipLoading = false,
  accentColors,
  onAuthSuccess,
  onGateDismissed
}: AuthGateProps) {
  const [adminId, setAdminId] = useState('');
  const [password, setPassword] = useState('');
  const [showPass, setShowPass] = useState(false);
  const [remember, setRemember] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [shakeForm, setShakeForm] = useState(false);
  const [phase, setPhase] = useState<'loading' | 'login' | 'done'>(
    skipLoading ? 'login' : 'loading'
  );
  const [loadingCleared, setLoadingCleared] = useState(skipLoading);
  const [loadingFinished, setLoadingFinished] = useState(skipLoading);

  const loadingRef = useRef<HTMLElement | null>(null);
  const shakeRef = useRef<HTMLDivElement | null>(null);
  const auraRef = useRef<HTMLDivElement | null>(null);
  const vigRef = useRef<HTMLDivElement | null>(null);
  const flashRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const headRef = useRef<HTMLDivElement | null>(null);
  const armRef = useRef<HTMLDivElement | null>(null);
  const barWrapRef = useRef<HTMLDivElement | null>(null);
  const barFillRef = useRef<HTMLElement | null>(null);
  const lensRef = useRef<SVGPathElement | null>(null);
  const eyeLRef = useRef<SVGGElement | null>(null);
  const eyeRRef = useRef<SVGGElement | null>(null);
  const adminInputRef = useRef<HTMLInputElement | null>(null);

  const authStatusRef = useRef({ authChecked, authenticated });
  authStatusRef.current = { authChecked, authenticated };

  useEffect(() => {
    if (skipLoading) {
      setLoadingCleared(true);
      setLoadingFinished(true);
      setPhase(authenticated ? 'done' : 'login');
      return;
    }

    let rafId = 0;
    let t0: number | null = null;
    let switched = false;
    let waitingSwitch = false;
    let reducedTimer: ReturnType<typeof setTimeout> | null = null;

    const renderFrame = (ms: number) => {
      const head = headRef.current;
      const body = bodyRef.current;
      const arm = armRef.current;
      const aura = auraRef.current;
      const vig = vigRef.current;
      const flash = flashRef.current;
      const shake = shakeRef.current;
      const lens = lensRef.current;
      const eyeL = eyeLRef.current;
      const eyeR = eyeRRef.current;
      const barWrap = barWrapRef.current;
      const barFill = barFillRef.current;
      const loading = loadingRef.current;
      if (
        !head ||
        !body ||
        !arm ||
        !aura ||
        !vig ||
        !flash ||
        !shake ||
        !lens ||
        !eyeL ||
        !eyeR ||
        !barWrap ||
        !barFill ||
        !loading
      ) {
        return;
      }

      const halos = loading.querySelectorAll<SVGPathElement>('.halo');
      const irises = loading.querySelectorAll<SVGGElement>('.ir');

      const ign = eio(seg(ms, 200, 1350));
      const hoodA = eo3(seg(ms, 350, 1600));
      const bodyA = eo3(seg(ms, 700, 1900)) * 0.9;
      head.style.opacity = String(hoodA);
      body.style.opacity = String(bodyA);

      let ot = lerp(0, 0.42, ign);
      let ob = lerp(0, 0.4, ign);
      const ang = eio(seg(ms, 1350, 1950));
      ot = lerp(ot, 0.64, ang);
      ob = lerp(ob, 0.58, ang);
      const lock = eio(seg(ms, 2500, 3200));
      ot = lerp(ot, 0.46, lock);
      ob = lerp(ob, 0.48, lock);
      const blink = bump(ms, 2260, 2330, 2420);
      ot *= 1 - blink * 0.92;
      ob *= 1 - blink * 0.7;
      const d = lensD(ot, ob);
      lens.setAttribute('d', d);
      halos.forEach((h) => h.setAttribute('d', d));

      const charge = eio(seg(ms, 2700, T_SHOT));
      const glow = ign * (1 + 0.1 * Math.sin(ms / 85)) * (1 + 0.5 * charge);
      halos.forEach((h) => {
        h.style.opacity = String(clamp(glow * 0.75, 0, 1));
      });
      aura.style.opacity = String(clamp(ign * 0.8 + charge * 0.7, 0, 1));
      vig.style.opacity = String(charge * 0.9);

      const gz = eio(seg(ms, 1500, 2400));
      const gx = lerp(0, 6, gz);
      const gy = lerp(2, 9, gz);
      irises.forEach((i) =>
        i.setAttribute('transform', `translate(${gx.toFixed(2)},${gy.toFixed(2)})`)
      );

      const pose = eio(seg(ms, 1700, 2650));
      const breath = Math.sin(ms / 650) * 0.25;
      const tx = lerp(0, -3.5, pose);
      const ty = lerp(0, 2, pose) + breath;
      const rot = lerp(0, -13, pose);
      const sc = lerp(1, 0.86, pose);
      head.style.transform = `translate(${tx}%,${ty}%) rotate(${rot}deg) scale(${sc})`;

      const sep = lerp(95, 76, pose);
      const sL = lerp(1, 0.9, pose);
      const sR = lerp(1, 1.12, pose);
      eyeL.setAttribute('transform', `translate(${270 - sep},400) scale(${sL})`);
      eyeR.setAttribute(
        'transform',
        `translate(${270 + sep},${400 - lerp(0, 2, pose)}) scale(${-sR},${sR})`
      );

      const ap = eo3(seg(ms, 1350, 2850));
      const aOp = eo3(seg(ms, 1350, 1750));
      const rec = bump(ms, T_SHOT, T_SHOT + 35, T_SHOT + 330);
      const trem = ms > 2850 && ms < T_SHOT ? Math.sin(ms / 28) * 0.06 : 0;
      const ax = lerp(-8, 0, ap) + trem;
      const ay = lerp(42, -AIM_UP, ap) - rec * 1.6;
      const as = lerp(0.5, 1, ap) * (1 + 0.08 * rec);
      const ar = lerp(14, 0, ap) - rec * 3;
      arm.style.opacity = String(aOp);
      arm.style.transform = `translate(${ax}%,${ay}%) rotate(${ar}deg) scale(${as})`;

      let fl = 0;
      if (ms >= T_SHOT) {
        fl = ms < T_SHOT + 70 ? (ms - T_SHOT) / 70 : 1 - eo3(seg(ms, T_SHOT + 70, T_END));
      }
      flash.style.opacity = String(fl);
      const sh = ms >= T_SHOT ? Math.pow(1 - seg(ms, T_SHOT, T_SHOT + 520), 2) * 16 : 0;
      shake.style.transform = sh
        ? `translate(${(Math.sin(ms * 0.9) * sh).toFixed(1)}px,${(
            Math.cos(ms * 1.3) * sh
          ).toFixed(1)}px)`
        : '';

      barWrap.style.opacity = String(ms < T_SHOT - 150 ? eo3(seg(ms, 500, 900)) : 0);
      barFill.style.width = `${seg(ms, 300, T_SHOT - 200) * 100}%`;
    };

    const trySwitch = () => {
      if (switched) return;
      if (!authStatusRef.current.authChecked) {
        waitingSwitch = true;
        return;
      }
      switched = true;
      setLoadingCleared(true);
      if (authStatusRef.current.authenticated) {
        setPhase('done');
        onGateDismissed();
      } else {
        setPhase('login');
        setTimeout(() => adminInputRef.current?.focus({ preventScroll: true }), 160);
      }
    };

    const pollAuthReady = () => {
      if (waitingSwitch && authStatusRef.current.authChecked && !switched) {
        trySwitch();
      } else if (waitingSwitch && !switched) {
        rafId = requestAnimationFrame(pollAuthReady);
      }
    };

    const tick = (now: number) => {
      if (t0 === null) t0 = now;
      const ms = now - t0;
      renderFrame(ms);
      if (ms >= T_SWITCH) trySwitch();
      if (ms < T_END) {
        rafId = requestAnimationFrame(tick);
      } else {
        setLoadingFinished(true);
        if (waitingSwitch && !switched) {
          rafId = requestAnimationFrame(pollAuthReady);
        }
      }
    };

    renderFrame(0);
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      renderFrame(2900);
      if (flashRef.current) flashRef.current.style.opacity = '0';
      reducedTimer = setTimeout(() => {
        trySwitch();
        setLoadingFinished(true);
      }, 800);
    } else {
      rafId = requestAnimationFrame(tick);
    }

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      if (reducedTimer) clearTimeout(reducedTimer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [skipLoading]);

  // Dismiss gate immediately once session authentication is confirmed, or transition to login/denied
  useEffect(() => {
    if (!authChecked) return;
    if (authenticated) {
      setLoadingCleared(true);
      setLoadingFinished(true);
      setPhase('done');
      onGateDismissed();
    } else if (phase === 'loading' && (loadingCleared || skipLoading)) {
      setLoadingCleared(true);
      setLoadingFinished(true);
      setPhase('login');
    }
  }, [authChecked, authenticated, loadingCleared, skipLoading, phase, onGateDismissed]);

  // Hard fallback timer so background/throttled WebViews never stay stuck on loading
  useEffect(() => {
    if (phase !== 'loading') return;
    const t = window.setTimeout(() => {
      if (authStatusRef.current.authenticated) {
        setLoadingCleared(true);
        setLoadingFinished(true);
        setPhase('done');
        onGateDismissed();
      } else if (authStatusRef.current.authChecked) {
        setLoadingCleared(true);
        setLoadingFinished(true);
        setPhase('login');
      }
    }, 4500);
    return () => window.clearTimeout(t);
  }, [phase, authChecked, onGateDismissed]);

  const triggerError = (msg: string) => {
    setErrorMsg(msg);
    setShakeForm(false);
    requestAnimationFrame(() => setShakeForm(true));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const id = adminId.trim();
    const pw = password;
    setErrorMsg('');

    if (!id || !pw) {
      triggerError('Enter Admin ID and Password');
      return;
    }

    setSubmitting(true);
    try {
      const endpoint = needsBootstrap ? '/api/auth/bootstrap' : '/api/auth/login';
      const r = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest'
        },
        credentials: 'same-origin',
        body: JSON.stringify({ adminId: id, password: pw, remember })
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.ok || !data.admin) {
        triggerError(data.error || 'Invalid Admin ID or Password');
        return;
      }
      onAuthSuccess(
        data.admin,
        remember,
        typeof data.sessionToken === 'string' ? data.sessionToken : undefined
      );
      setPhase('done');
      onGateDismissed();
    } catch {
      triggerError('Connection error');
    } finally {
      setSubmitting(false);
    }
  };

  const resolvedAccents = accentColors || readStoredAccentPair();
  const gateThemeStyle = resolvedAccents
    ? ({
        '--ag-accent': resolvedAccents[0],
        '--ag-accent2': resolvedAccents[1]
      } as React.CSSProperties)
    : undefined;

  return (
    <div id="auth-gate" style={gateThemeStyle}>
      {/* Shared SVG defs from attached loading screen */}
      <svg width="0" height="0" style={{ position: 'absolute' }} aria-hidden="true">
        <defs>
          <filter id="fur" x="-6%" y="-6%" width="112%" height="112%" colorInterpolationFilters="sRGB">
            <feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves={2} seed={4} result="n" />
            <feDisplacementMap
              in="SourceGraphic"
              in2="n"
              scale={9}
              xChannelSelector="R"
              yChannelSelector="G"
              result="d"
            />
            <feTurbulence
              type="fractalNoise"
              baseFrequency="2.4 1.7"
              numOctaves={1}
              seed={9}
              result="n2"
            />
            <feColorMatrix
              in="n2"
              type="matrix"
              values="0 0 0 0 .88  0 0 0 0 .88  0 0 0 0 .9  0 0 0 4 -2.3"
              result="sp"
            />
            <feComposite in="sp" in2="d" operator="in" result="spc" />
            <feComponentTransfer in="spc" result="spc2">
              <feFuncA type="linear" slope={0.32} />
            </feComponentTransfer>
            <feMerge>
              <feMergeNode in="d" />
              <feMergeNode in="spc2" />
            </feMerge>
          </filter>
          <filter id="soft6" x="-10%" y="-10%" width="120%" height="120%">
            <feGaussianBlur stdDeviation={6} />
          </filter>
          <filter id="soft2" x="-10%" y="-10%" width="120%" height="120%">
            <feGaussianBlur stdDeviation={2} />
          </filter>
          <filter id="soft9" x="-20%" y="-20%" width="140%" height="140%">
            <feGaussianBlur stdDeviation={9} />
          </filter>
          <filter id="eyeGlow" x="-60%" y="-160%" width="220%" height="420%">
            <feGaussianBlur stdDeviation={11} />
          </filter>

          <radialGradient id="hoodG" cx=".45" cy=".16" r=".85">
            <stop offset="0" stopColor="#7b7b80" />
            <stop offset=".3" stopColor="#55565b" />
            <stop offset=".65" stopColor="#2e2e33" />
            <stop offset="1" stopColor="#121214" />
          </radialGradient>
          <linearGradient id="bodyG" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#26262a" />
            <stop offset=".55" stopColor="#0e0e11" />
            <stop offset="1" stopColor="#000" />
          </linearGradient>
          <linearGradient id="bodyRim" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0" stopColor="#fff" stopOpacity=".2" />
            <stop offset=".22" stopColor="#fff" stopOpacity="0" />
            <stop offset=".78" stopColor="#fff" stopOpacity="0" />
            <stop offset="1" stopColor="#fff" stopOpacity=".12" />
          </linearGradient>
          <linearGradient id="sleeveG" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#b4b4b7" />
            <stop offset=".55" stopColor="#6a6a6d" />
            <stop offset="1" stopColor="#2d2d30" />
          </linearGradient>
          <linearGradient id="skinG" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#f6d9c6" />
            <stop offset=".6" stopColor="#d9a891" />
            <stop offset="1" stopColor="#9c6650" />
          </linearGradient>
          <linearGradient id="gunX" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0" stopColor="#4b4d51" />
            <stop offset=".14" stopColor="#8d8f93" />
            <stop offset=".42" stopColor="#c4c5c8" />
            <stop offset=".72" stopColor="#a1a3a7" />
            <stop offset=".9" stopColor="#6a6c70" />
            <stop offset="1" stopColor="#3b3c40" />
          </linearGradient>
          <linearGradient id="gunHaze" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#000" stopOpacity=".55" />
            <stop offset=".45" stopColor="#000" stopOpacity="0" />
          </linearGradient>
          <radialGradient id="gunRed" cx=".5" cy=".1" r=".5">
            <stop offset="0" stopColor="#ff3a20" stopOpacity=".28" />
            <stop offset="1" stopColor="#ff3a20" stopOpacity="0" />
          </radialGradient>
          <radialGradient id="muzzleG" cx=".5" cy=".5" r=".5">
            <stop offset="0" stopColor="#000" />
            <stop offset=".7" stopColor="#050506" />
            <stop offset="1" stopColor="#2a2b2e" />
          </radialGradient>

          <radialGradient id="scl" cx=".5" cy=".5" r=".62">
            <stop offset="0" stopColor="#ffffff" />
            <stop offset=".6" stopColor="#ffe8e2" />
            <stop offset="1" stopColor="#ff6a4a" />
          </radialGradient>
          <radialGradient id="irisG" cx=".5" cy=".5" r=".5">
            <stop offset="0" stopColor="#150000" />
            <stop offset=".4" stopColor="#2a0300" />
            <stop offset=".56" stopColor="#ff2a0e" />
            <stop offset=".74" stopColor="#ff5a24" />
            <stop offset=".92" stopColor="#c81500" />
            <stop offset="1" stopColor="#7a0a00" />
          </radialGradient>
          <linearGradient id="lidShade" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#000" stopOpacity=".9" />
            <stop offset=".5" stopColor="#000" stopOpacity="0" />
          </linearGradient>
          <clipPath id="lensClip">
            <path ref={lensRef} id="lensPath" d="" />
          </clipPath>
        </defs>
      </svg>

      {!skipLoading && !loadingFinished ? (
        <section
          ref={loadingRef}
          className={`screen${loadingCleared ? ' clear' : ''}`}
          id="loading"
          aria-hidden="true"
        >
          <div ref={auraRef} id="aura" style={loadingCleared ? { display: 'none' } : undefined} />

          <div
            ref={shakeRef}
            id="shake"
            style={loadingCleared ? { visibility: 'hidden' } : undefined}
          >
            <div ref={bodyRef} className="layer" id="body">
              <svg viewBox="0 0 540 960">
                <g filter="url(#fur)">
                  <path
                    d="M122 600C98 720 80 850 64 960L476 960C460 850 442 720 418 600Z"
                    fill="url(#bodyG)"
                  />
                </g>
                <path
                  d="M122 600C98 720 80 850 64 960L476 960C460 850 442 720 418 600Z"
                  fill="url(#bodyRim)"
                  opacity=".55"
                />
                <g fill="none" stroke="#fff" strokeLinecap="round">
                  <path d="M226 640C224 700 226 760 230 800" strokeOpacity=".14" strokeWidth="4" />
                  <path d="M306 640C308 700 306 765 302 805" strokeOpacity=".14" strokeWidth="4" />
                  <path
                    d="M160 700C150 780 144 860 140 940"
                    strokeOpacity=".05"
                    strokeWidth="10"
                  />
                  <path
                    d="M385 700C392 780 396 860 400 940"
                    strokeOpacity=".05"
                    strokeWidth="10"
                  />
                </g>
              </svg>
            </div>

            <div ref={headRef} className="layer" id="head">
              <svg id="hoodSvg" viewBox="0 0 540 960">
                <g filter="url(#fur)">
                  <path
                    d="M46 470C18 230 118 54 276 50C424 46 514 205 500 446C495 540 470 604 428 636C392 612 336 650 268 652C204 652 152 610 112 632C72 596 50 540 46 470Z"
                    fill="url(#hoodG)"
                  />
                </g>
                <path
                  d="M90 250C130 120 220 70 300 68"
                  fill="none"
                  stroke="#fff"
                  strokeOpacity=".14"
                  strokeWidth="12"
                  strokeLinecap="round"
                  filter="url(#soft9)"
                />
                <path
                  d="M70 430C66 270 150 190 272 188C396 186 482 280 476 430C472 520 430 590 330 612C290 620 250 620 215 610C120 586 74 520 70 430Z"
                  fill="#000"
                  filter="url(#soft6)"
                />
                <path
                  d="M46 470C18 230 118 54 276 50C424 46 514 205 500 446"
                  fill="none"
                  stroke="#fff"
                  strokeOpacity=".1"
                  strokeWidth="2"
                  filter="url(#soft2)"
                />
              </svg>
              <svg id="eyes" viewBox="0 0 540 960">
                <g ref={eyeLRef} id="eyeL">
                  <path
                    className="halo"
                    fill="#ff2a10"
                    stroke="#ff2a10"
                    strokeWidth="6"
                    filter="url(#eyeGlow)"
                  />
                  <g clipPath="url(#lensClip)">
                    <rect x="-70" y="-50" width="140" height="100" fill="url(#scl)" />
                    <g className="ir">
                      <circle r="28" fill="url(#irisG)" />
                      <circle r="11" fill="#000" />
                      <circle cx="-9" cy="-10" r="3.5" fill="#fff" opacity=".55" />
                    </g>
                    <rect x="-70" y="-50" width="140" height="62" fill="url(#lidShade)" />
                  </g>
                </g>
                <g ref={eyeRRef} id="eyeR">
                  <path
                    className="halo"
                    fill="#ff2a10"
                    stroke="#ff2a10"
                    strokeWidth="6"
                    filter="url(#eyeGlow)"
                  />
                  <g clipPath="url(#lensClip)">
                    <rect x="-70" y="-50" width="140" height="100" fill="url(#scl)" />
                    <g className="ir">
                      <circle r="28" fill="url(#irisG)" />
                      <circle r="11" fill="#000" />
                      <circle cx="-9" cy="-10" r="3.5" fill="#fff" opacity=".55" />
                    </g>
                    <rect x="-70" y="-50" width="140" height="62" fill="url(#lidShade)" />
                  </g>
                </g>
              </svg>
            </div>

            <div ref={armRef} className="layer" id="arm">
              <svg viewBox="0 0 540 960">
                <g filter="url(#fur)">
                  <path
                    d="M58 710C50 610 90 540 160 522C212 510 252 540 238 598C228 642 216 692 192 744C150 796 88 796 58 710Z"
                    fill="url(#sleeveG)"
                  />
                </g>
                <path
                  d="M92 748C130 786 190 784 214 732"
                  fill="none"
                  stroke="#1d1d20"
                  strokeWidth="16"
                  strokeLinecap="round"
                  opacity=".7"
                  filter="url(#soft2)"
                />
                <path
                  d="M330 744C320 700 326 662 342 650C362 650 366 700 356 750C350 762 334 760 330 744Z"
                  fill="url(#skinG)"
                />
                <g id="gun" transform="translate(0 650) scale(1 .82) translate(0 -650)">
                  <path d="M243 488L296 488L306 612L372 930L204 930L234 612Z" fill="url(#gunX)" />
                  <path d="M243 488L296 488L306 612L372 930L204 930L234 612Z" fill="url(#gunHaze)" />
                  <path d="M243 488L296 488L306 612L372 930L204 930L234 612Z" fill="url(#gunRed)" />
                  <path
                    d="M243 488L234 612L204 930"
                    fill="none"
                    stroke="#fff"
                    strokeOpacity=".35"
                    strokeWidth="1.5"
                  />
                  <path d="M234 612L306 612" stroke="#000" strokeOpacity=".35" strokeWidth="2" />
                  <g stroke="#000" strokeOpacity=".28" strokeWidth="2.2">
                    <path d="M239 556L301 556" />
                    <path d="M237 570L303 570" />
                    <path d="M236 584L304 584" />
                    <path d="M235 598L305 598" />
                  </g>
                  <ellipse cx="270" cy="522" rx="20" ry="7" fill="#fff" opacity=".14" />
                  <path
                    d="M246 477H292V500H276L272 490H266L262 500H246Z"
                    fill="#1a1a1c"
                    stroke="#9c9ea2"
                    strokeWidth="1.2"
                  />
                  <rect
                    x="268"
                    y="778"
                    width="24"
                    height="22"
                    fill="#18181a"
                    stroke="#a4a6aa"
                    strokeWidth="1.4"
                  />
                  <rect x="276" y="786" width="8" height="8" fill="#0a0a0b" />
                  <ellipse
                    cx="288"
                    cy="930"
                    rx="68"
                    ry="30"
                    fill="url(#muzzleG)"
                    stroke="#6d6f73"
                    strokeWidth="3"
                  />
                  <ellipse cx="288" cy="932" rx="38" ry="15" fill="#000" stroke="#2c2d30" strokeWidth="2" />
                </g>
                <path
                  d="M150 764C122 732 118 690 140 650C156 628 196 626 216 652C224 702 228 762 210 802C192 814 168 802 150 764Z"
                  fill="url(#skinG)"
                />
                <g fill="none" stroke="#6b3d2c" strokeOpacity=".4" strokeWidth="2" strokeLinecap="round">
                  <path d="M152 690C172 696 196 696 216 688" />
                  <path d="M148 722C172 730 198 730 222 720" />
                  <path d="M152 752C174 760 198 760 220 750" />
                </g>
              </svg>
            </div>
            <div ref={vigRef} id="vig" />
          </div>

          <div ref={flashRef} id="flash" />
          <div ref={barWrapRef} className="bar" style={loadingCleared ? { display: 'none' } : undefined}>
            <i ref={barFillRef} id="barFill" />
          </div>
        </section>
      ) : null}

      <section className={`screen${phase === 'login' ? ' in' : ''}`} id="login">
        {miniAppDenied?.denied ? (
          <div className="card" id="accessDeniedCard" role="alert">
            <div
              style={{
                width: 56,
                height: 56,
                margin: '0 auto 16px',
                borderRadius: 16,
                display: 'grid',
                placeItems: 'center',
                background: 'color-mix(in srgb, var(--ag-danger) 18%, transparent)',
                border: '1px solid color-mix(in srgb, var(--ag-danger) 42%, transparent)',
                color: 'var(--ag-danger)'
              }}
            >
              <svg
                width="28"
                height="28"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M12 3l7 3v5c0 4.5-3 8.3-7 9.8C8 19.3 5 15.5 5 11V6l7-3z" />
                <path d="M9.5 9.5l5 5M14.5 9.5l-5 5" />
              </svg>
            </div>
            <h1 className="card-title" style={{ marginBottom: 10 }}>
              Access Denied
            </h1>
            <p
              style={{
                margin: '0 0 16px',
                textAlign: 'center',
                fontSize: 14,
                lineHeight: 1.5,
                color: 'var(--ag-muted)'
              }}
            >
              {miniAppDenied.message ||
                'Your Telegram account is not authorized to access this Admin Panel.'}
            </p>
            {miniAppDenied.telegramUserId ? (
              <p
                style={{
                  margin: '0 0 20px',
                  textAlign: 'center',
                  fontSize: 12.5,
                  color: 'var(--ag-muted)',
                  fontVariantNumeric: 'tabular-nums'
                }}
              >
                Telegram ID: {miniAppDenied.telegramUserId}
              </p>
            ) : null}
            {!miniAppDenied.telegramUserId ? (
              <button
                type="button"
                className="btn"
                style={{ marginBottom: 10 }}
                onClick={() => window.location.reload()}
              >
                Retry
              </button>
            ) : null}
            {typeof (window as any)?.Telegram?.WebApp?.close === 'function' ? (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  try {
                    (window as any).Telegram.WebApp.close();
                  } catch {}
                }}
              >
                Close Mini App
              </button>
            ) : null}
          </div>
        ) : (
          <form
            className={`card${shakeForm ? ' shake' : ''}`}
            id="form"
            autoComplete="on"
            noValidate
            onSubmit={handleSubmit}
          >
            <h1 className="card-title">Dark Team</h1>
            {needsBootstrap ? (
              <p className="setup-hint">Create first admin account (Telegram User ID &amp; Password)</p>
            ) : null}
            <div className="field">
              <input
                ref={adminInputRef}
                type="text"
                id="adminId"
                name="username"
                placeholder={needsBootstrap ? 'Telegram User ID' : 'Admin ID'}
                aria-label="Admin ID"
                autoComplete="username"
                autoCapitalize="off"
                spellCheck={false}
                value={adminId}
                onChange={(e) => setAdminId(e.target.value)}
              />
            </div>
            <div className="field">
              <input
                type={showPass ? 'text' : 'password'}
                id="adminPass"
                name="password"
                placeholder="Admin Password"
                aria-label="Admin Password"
                autoComplete={needsBootstrap ? 'new-password' : 'current-password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
              <button
                type="button"
                className="toggle"
                id="toggle"
                aria-label={showPass ? 'Hide password' : 'Show password'}
                onClick={() => setShowPass((v) => !v)}
              >
                <svg
                  width="20"
                  height="20"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" />
                  <circle cx="12" cy="12" r="3" />
                  <path id="slash" d="M3 3l18 18" style={{ display: showPass ? 'block' : 'none' }} />
                </svg>
              </button>
            </div>
            <label className="remember">
              <input
                type="checkbox"
                id="remember"
                checked={remember}
                onChange={(e) => setRemember(e.target.checked)}
              />
              <span className="box">
                <svg viewBox="0 0 24 24">
                  <path d="M5 12.5l4.5 4.5L19 7.5" />
                </svg>
              </span>
              <span>Remember me</span>
            </label>
            <button className="btn" id="submit" type="submit" disabled={submitting}>
              {submitting
                ? needsBootstrap
                  ? 'Setting up...'
                  : 'Logging in...'
                : needsBootstrap
                  ? 'Setup & Login'
                  : 'Login'}
            </button>
            <div className={`err${errorMsg ? ' show' : ''}`} id="err" role="alert">
              {errorMsg}
            </div>
          </form>
        )}
      </section>
    </div>
  );
}
