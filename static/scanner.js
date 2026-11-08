/* Continuous, local QR recognition. No camera images leave the device. */
(() => {
  "use strict";
  // A code re-arms only after it has been out of view for this long.
  const LATCH_RELEASE_MS = 2200;
  // The accepted area matches the centre crop used by the QR decoder.
  const GUIDE_RATIO = 0.84;
  // Smaller codes are treated as background tickets further down the queue.
  const MIN_CODE_RATIO = 0.08;
  // No new video frame for this long means the stream has silently frozen.
  const STALL_MS = 4000;
  const RECOVERY_COOLDOWN_MS = 60000;
  const RECOVERY_WINDOW_MS = 120000;
  const REPEAT_WINDOW_MS = 30000;
  const CLOCK_SLACK_SECONDS = 2;

  /* Accept a code only if it is centred and large enough to be the ticket being presented. */
  function qualifies(corners, centerX, centerY, side) {
    if (!Array.isArray(corners) || corners.length < 3) return false;
    const middleX = corners.reduce((sum, point) => sum + point.x, 0) / corners.length;
    const middleY = corners.reduce((sum, point) => sum + point.y, 0) / corners.length;
    const size = Math.max(
      ...corners.map((point, index) => {
        const next = corners[(index + 1) % corners.length];
        return Math.hypot(next.x - point.x, next.y - point.y);
      }),
    );
    const reach = (side * GUIDE_RATIO) / 2;
    return (
      Math.abs(middleX - centerX) <= reach &&
      Math.abs(middleY - centerY) <= reach &&
      size >= side * MIN_CODE_RATIO
    );
  }

  /*
   * Tells apart outcomes the server reports identically as ALREADY SCANNED:
   * this phone's own earlier request versus a ticket used elsewhere. The times
   * compared are both server times, so a wrong phone clock cannot affect this.
   * It only changes the wording shown; the server remains the sole authority.
   */
  class ScanMemory {
    constructor() {
      this.clear();
    }

    clear() {
      this.interrupted = new Map();
      this.grants = new Map();
    }

    prune(now) {
      for (const [code, startedAt] of this.interrupted) {
        if (now - startedAt > RECOVERY_WINDOW_MS) this.interrupted.delete(code);
      }
      for (const [code, grant] of this.grants) {
        if (now - grant.at > REPEAT_WINDOW_MS) this.grants.delete(code);
      }
    }

    /* The request may or may not have reached the server. The first attempt is kept. */
    noteInterrupted(code, startedAt) {
      if (!this.interrupted.has(code)) this.interrupted.set(code, startedAt);
    }

    classify(code, data, now, gate, operator) {
      this.prune(now);
      const pending = this.interrupted.get(code);
      this.interrupted.delete(code);
      const ticket = data.ticket;
      if (data.result === "ACCESS GRANTED") {
        this.grants.set(code, { at: now, firstTime: ticket?.first_time });
        return { kind: "granted" };
      }
      if (data.result !== "ALREADY SCANNED" || !ticket) return { kind: "other" };
      const sameStation = ticket.first_gate === gate && ticket.first_user === operator;
      const age = (Date.parse(data.checked_at) - Date.parse(ticket.first_time)) / 1000;
      if (
        sameStation &&
        pending !== undefined &&
        age <= (now - pending) / 1000 + CLOCK_SLACK_SECONDS
      ) {
        this.grants.set(code, { at: now, firstTime: ticket.first_time });
        return { kind: "recovered" };
      }
      const grant = this.grants.get(code);
      if (sameStation && grant && grant.firstTime === ticket.first_time) {
        return { kind: "repeat", seconds: Math.max(0, Math.round((now - grant.at) / 1000)) };
      }
      return { kind: "duplicate" };
    }
  }

  class TicketCamera {
    constructor({ video, onRead, onState, canRead = () => true }) {
      this.video = video;
      this.onRead = onRead;
      this.onState = onState;
      this.canRead = canRead;
      this.canvas = document.createElement("canvas");
      this.context = this.canvas.getContext("2d", { willReadFrequently: true });
      this.stream = null;
      this.running = false;
      this.generation = 0;
      this.frame = 0;
      this.detector = null;
      this.wakeLock = null;
      this.lastRecoveryAt = -Infinity;
      this.resetWatchdog();
      this.release();
    }

    release() {
      // code -> when it left view; 0 while it is still visible.
      this.latched = new Map();
      this.candidate = "";
      this.candidateCount = 0;
    }

    resetWatchdog() {
      this.lastTickAt = 0;
      this.lastAdvanceAt = 0;
      this.lastObservedTime = -1;
    }

    /* Keep the gate phone awake while scanning. Unsupported browsers simply skip this. */
    async holdScreen() {
      const wakeLock = window.navigator?.wakeLock;
      if (!wakeLock || !this.running || this.wakeLock) return;
      try {
        const lock = await wakeLock.request("screen");
        if (!this.running) {
          lock.release().catch(() => {});
          return;
        }
        this.wakeLock = lock;
        lock.addEventListener("release", () => {
          if (this.wakeLock === lock) this.wakeLock = null;
        });
      } catch (_) {
        /* Low battery or a hidden page can refuse the lock; it is retried on return. */
      }
    }

    releaseScreen() {
      const lock = this.wakeLock;
      this.wakeLock = null;
      lock?.release().catch(() => {});
    }

    /* Restart a dead stream once; a second failure soon after stays visible as an error. */
    recover(now = performance.now()) {
      if (now - this.lastRecoveryAt < RECOVERY_COOLDOWN_MS) {
        this.fail();
        return;
      }
      this.lastRecoveryAt = now;
      this.stop();
      return this.start();
    }

    async start() {
      if (this.running || this.starting) return;
      const generation = ++this.generation;
      this.starting = true;
      this.onState("starting");
      try {
        if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
          throw new Error(
            "Camera access requires HTTPS and a supported browser.",
          );
        }
        if (typeof window.jsQR !== "function")
          throw new Error("QR reader could not load.");
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            facingMode: { ideal: "environment" },
            width: { ideal: 1920 },
            height: { ideal: 1080 },
            frameRate: { ideal: 24, max: 30 },
          },
        });
        if (generation !== this.generation) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        this.stream = stream;
        const track = stream.getVideoTracks()[0];
        try {
          const capabilities = track.getCapabilities?.();
          if (capabilities?.focusMode?.includes("continuous")) {
            await track.applyConstraints({
              advanced: [{ focusMode: "continuous" }],
            });
          }
        } catch (_) {
          /* Autofocus controls are optional on mobile devices. */
        }
        if (generation !== this.generation) return;
        this.video.srcObject = stream;
        this.video.muted = true;
        this.video.setAttribute("playsinline", "");
        await this.video.play();
        if (generation !== this.generation) return;
        if ("BarcodeDetector" in window) {
          try {
            const formats = await BarcodeDetector.getSupportedFormats();
            if (formats.includes("qr_code"))
              this.detector = new BarcodeDetector({ formats: ["qr_code"] });
          } catch (_) {
            this.detector = null;
          }
        }
        if (generation !== this.generation) return;
        this.running = true;
        this.starting = false;
        this.lastVideoTime = -1;
        this.lastFrameAt = 0;
        this.frameCount = 0;
        this.resetWatchdog();
        this.release();
        stream.getVideoTracks().forEach((track) =>
          track.addEventListener(
            "ended",
            () => {
              if (generation === this.generation) this.fail();
            },
            { once: true },
          ),
        );
        this.onState("active");
        this.holdScreen();
        this.schedule(generation);
      } catch (_) {
        if (generation === this.generation) this.fail();
      } finally {
        if (generation === this.generation) this.starting = false;
      }
    }

    stop() {
      ++this.generation;
      this.running = false;
      this.starting = false;
      cancelAnimationFrame(this.frame);
      if (this.stream) this.stream.getTracks().forEach((track) => track.stop());
      this.stream = null;
      this.releaseScreen();
      this.video.pause();
      this.video.srcObject = null;
      this.detector = null;
      this.release();
      this.onState("off");
    }

    fail() {
      this.stop();
      this.onState("error");
    }

    schedule(generation) {
      if (this.running && generation === this.generation) {
        this.frame = requestAnimationFrame((now) => this.tick(now, generation));
      }
    }

    async tick(now, generation) {
      if (!this.running || generation !== this.generation) return;
      if (this.isStalled(now)) {
        this.recover();
        return;
      }
      if (
        document.hidden ||
        !this.canRead() ||
        now - this.lastFrameAt < 160 ||
        this.video.readyState < 2 ||
        this.video.currentTime === this.lastVideoTime
      ) {
        this.schedule(generation);
        return;
      }
      this.lastFrameAt = now;
      this.lastVideoTime = this.video.currentTime;
      try {
        let value = "";
        if (this.detector) {
          try {
            value = this.pickDetected(await this.detector.detect(this.video));
          } catch (_) {
            this.detector = null;
          }
        }
        if (!value) value = this.decodeCanvas();
        if (generation !== this.generation) return;
        const stamp = performance.now();
        this.updateLatches(value, stamp);
        if (value && !this.latched.has(value)) {
          this.candidateCount =
            value === this.candidate ? this.candidateCount + 1 : 1;
          this.candidate = value;
          // Two consecutive video frames must agree before submitting a ticket.
          if (this.candidateCount >= 2) {
            this.latched.set(value, 0);
            this.candidate = "";
            this.candidateCount = 0;
            await this.onRead(value);
          }
        } else {
          this.candidate = "";
          this.candidateCount = 0;
        }
      } catch (_) {
        // A transient video-frame read error must not stop a live camera.
      }
      this.schedule(generation);
    }

    /*
     * Every submitted code stays latched until it has been out of view for
     * LATCH_RELEASE_MS, so two tickets in frame cannot alternate resubmissions.
     */
    updateLatches(value, stamp) {
      for (const [code, leftAt] of this.latched) {
        if (code === value) this.latched.set(code, 0);
        else if (!leftAt) this.latched.set(code, stamp);
        else if (stamp - leftAt > LATCH_RELEASE_MS) this.latched.delete(code);
      }
    }

    /* A frozen stream keeps a live-looking preview, so it must be detected explicitly. */
    isStalled(now) {
      const video = this.video;
      // Ticks stop while hidden, locked or verifying. That gap is not a stall.
      if (document.hidden || now - this.lastTickAt > 1000) this.lastAdvanceAt = now;
      this.lastTickAt = now;
      if (video.currentTime !== this.lastObservedTime) {
        this.lastObservedTime = video.currentTime;
        this.lastAdvanceAt = now;
        return false;
      }
      return now - this.lastAdvanceAt > STALL_MS;
    }

    /* Choose the qualifying code nearest the centre of the frame. */
    pickDetected(codes) {
      const width = this.video.videoWidth;
      const height = this.video.videoHeight;
      const side = Math.min(width, height);
      if (!codes.length) return "";
      if (!side) return codes[0].rawValue || "";
      const centered = codes
        .filter((code) => qualifies(code.cornerPoints, width / 2, height / 2, side))
        .map((code) => ({
          value: code.rawValue,
          distance: code.cornerPoints.reduce(
            (sum, point) => sum + Math.hypot(point.x - width / 2, point.y - height / 2),
            0,
          ),
        }))
        .sort((first, second) => first.distance - second.distance);
      return centered[0]?.value || "";
    }

    decodeCanvas() {
      const width = this.video.videoWidth;
      const height = this.video.videoHeight;
      if (!width || !height || !this.context) return "";
      ++this.frameCount;
      // Concentrate pixels near the guide for small codes, with regular full
      // frame passes. This also covers codes outside the visible guide.
      const full = this.frameCount % 4 === 0;
      const side = Math.min(width, height) * 0.84;
      const sourceWidth = full ? width : side;
      const sourceHeight = full ? height : side;
      const scale = Math.min(
        1,
        (full ? 1200 : 960) / Math.max(sourceWidth, sourceHeight),
      );
      this.canvas.width = Math.round(sourceWidth * scale);
      this.canvas.height = Math.round(sourceHeight * scale);
      this.context.drawImage(
        this.video,
        (width - sourceWidth) / 2,
        (height - sourceHeight) / 2,
        sourceWidth,
        sourceHeight,
        0,
        0,
        this.canvas.width,
        this.canvas.height,
      );
      const image = this.context.getImageData(
        0,
        0,
        this.canvas.width,
        this.canvas.height,
      );
      const code = window.jsQR(image.data, image.width, image.height, {
        inversionAttempts: "attemptBoth",
      });
      if (!code?.data) return "";
      const { topLeftCorner, topRightCorner, bottomRightCorner, bottomLeftCorner } = code.location;
      return qualifies(
        [topLeftCorner, topRightCorner, bottomRightCorner, bottomLeftCorner],
        this.canvas.width / 2,
        this.canvas.height / 2,
        Math.min(width, height) * scale,
      )
        ? code.data
        : "";
    }
  }
  window.TicketCamera = TicketCamera;
  window.ScanMemory = ScanMemory;
  window.qualifiesAsPresented = qualifies;
})();
