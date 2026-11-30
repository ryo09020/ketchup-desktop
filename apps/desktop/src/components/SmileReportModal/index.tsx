import React, { useEffect, useRef, useState, useCallback } from 'react';
import {
  Camera,
  CameraOff,
  CheckCircle2,
  Sparkles,
  Smile,
  FastForward,
  X,
  ShieldCheck,
  Check,
  Flame,
  Target,
  ArrowRight,
} from 'lucide-react';
import {
  FilesetResolver,
  FaceLandmarker,
  NormalizedLandmark,
} from '@mediapipe/tasks-vision';
import classes from './index.module.scss';
import { useTranslation } from '@/providers/LanguageProvider';
import { api, Task } from '@/api/client';
import { getTodayLocalDateStr, parseReportBody } from '@/components/ReportViewer/reportParser';

export interface SmileReportResult {
  score: number;
  skipped: boolean;
}

interface SmileReportModalProps {
  isOpen: boolean;
  mode?: 'publish' | 'measure';
  defaultSkipScore?: number;
  onComplete: (result: SmileReportResult) => void;
  onClose: () => void;
}

const SMILE_THRESHOLD = 70;
const HOLD_DURATION_MS = 3000;

// Module-level singleton so local WASM & model are loaded at most once per app run
let faceLandmarkerPromise: Promise<FaceLandmarker> | null = null;

function getLocalFaceLandmarker(): Promise<FaceLandmarker> {
  if (faceLandmarkerPromise) return faceLandmarkerPromise;

  faceLandmarkerPromise = (async () => {
    const vision = await FilesetResolver.forVisionTasks('/mediapipe/wasm');
    const res = await fetch('/mediapipe/face_landmarker.task');
    if (!res.ok) {
      throw new Error(`Failed to load local face model: ${res.status}`);
    }
    const modelBuffer = new Uint8Array(await res.arrayBuffer());

    try {
      return await FaceLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetBuffer: modelBuffer,
          delegate: 'GPU',
        },
        outputFaceBlendshapes: true,
        runningMode: 'VIDEO',
        numFaces: 1,
      });
    } catch {
      return await FaceLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetBuffer: modelBuffer,
          delegate: 'CPU',
        },
        outputFaceBlendshapes: true,
        runningMode: 'VIDEO',
        numFaces: 1,
      });
    }
  })().catch((err) => {
    faceLandmarkerPromise = null;
    throw err;
  });

  return faceLandmarkerPromise;
}

function drawConnections(
  ctx: CanvasRenderingContext2D,
  landmarks: NormalizedLandmark[],
  connections: Array<{ start: number; end: number }>,
  width: number,
  height: number,
  strokeStyle: string,
  lineWidth: number
) {
  if (!connections || connections.length === 0) return;
  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = lineWidth;
  ctx.beginPath();
  for (const conn of connections) {
    const p1 = landmarks[conn.start];
    const p2 = landmarks[conn.end];
    if (!p1 || !p2) continue;
    ctx.moveTo(p1.x * width, p1.y * height);
    ctx.lineTo(p2.x * width, p2.y * height);
  }
  ctx.stroke();
}

function drawFaceSkeleton(
  canvas: HTMLCanvasElement,
  landmarks: NormalizedLandmark[] | undefined,
  videoWidth: number,
  videoHeight: number,
  isQualifying: boolean
) {
  if (canvas.width !== videoWidth || canvas.height !== videoHeight) {
    canvas.width = videoWidth;
    canvas.height = videoHeight;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  ctx.clearRect(0, 0, videoWidth, videoHeight);
  if (!landmarks || landmarks.length === 0) return;

  // 1. Subtle 3D face mesh tesselation
  drawConnections(
    ctx,
    landmarks,
    FaceLandmarker.FACE_LANDMARKS_TESSELATION,
    videoWidth,
    videoHeight,
    isQualifying ? 'rgba(52, 211, 153, 0.22)' : 'rgba(255, 255, 255, 0.16)',
    0.75
  );

  // 2. Face oval, eyes, eyebrows skeleton
  const mainColor = isQualifying ? 'rgba(16, 185, 129, 0.85)' : 'rgba(56, 189, 248, 0.82)';
  drawConnections(ctx, landmarks, FaceLandmarker.FACE_LANDMARKS_FACE_OVAL, videoWidth, videoHeight, mainColor, 1.5);
  drawConnections(ctx, landmarks, FaceLandmarker.FACE_LANDMARKS_LEFT_EYE, videoWidth, videoHeight, mainColor, 1.5);
  drawConnections(ctx, landmarks, FaceLandmarker.FACE_LANDMARKS_RIGHT_EYE, videoWidth, videoHeight, mainColor, 1.5);
  drawConnections(ctx, landmarks, FaceLandmarker.FACE_LANDMARKS_LEFT_EYEBROW, videoWidth, videoHeight, mainColor, 1.5);
  drawConnections(ctx, landmarks, FaceLandmarker.FACE_LANDMARKS_RIGHT_EYEBROW, videoWidth, videoHeight, mainColor, 1.5);

  // 3. Highlighted lips / smile skeleton
  const lipColor = isQualifying ? '#34d399' : '#fb7185';
  drawConnections(ctx, landmarks, FaceLandmarker.FACE_LANDMARKS_LIPS, videoWidth, videoHeight, lipColor, 2.3);

  // 4. Key expression joint nodes (mouth corners, lip center, cheek/eye anchors)
  const keyIndices = [61, 291, 0, 17, 13, 14, 33, 133, 362, 263, 10, 152, 234, 454];
  ctx.fillStyle = isQualifying ? '#a7f3d0' : '#bae6fd';
  for (const idx of keyIndices) {
    const pt = landmarks[idx];
    if (!pt) continue;
    ctx.beginPath();
    ctx.arc(pt.x * videoWidth, pt.y * videoHeight, idx === 61 || idx === 291 ? 3.5 : 2.2, 0, Math.PI * 2);
    ctx.fill();
  }
}

export const SmileReportModal: React.FC<SmileReportModalProps> = ({
  isOpen,
  mode = 'publish',
  defaultSkipScore = 75,
  onComplete,
  onClose,
}) => {
  const { language } = useTranslation();
  const isJa = language !== 'en';

  const [liveScore, setLiveScore] = useState(0);
  const [holdMs, setHoldMs] = useState(0);
  const [faceDetected, setFaceDetected] = useState(false);
  const [isInitializing, setIsInitializing] = useState(true);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [completedScore, setCompletedScore] = useState<number | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);
  const completedRef = useRef<boolean>(false);
  const actualScoreRef = useRef<number>(0);
  const holdMsRef = useRef<number>(0);
  const holdSamplesRef = useRef<number[]>([]);
  const lastFrameTimeRef = useRef<number>(0);
  const lastVideoTimeRef = useRef<number>(-1);
  const onCompleteRef = useRef(onComplete);

  onCompleteRef.current = onComplete;

  const stopCameraStream = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {}
      });
      streamRef.current = null;
    }
    if (videoRef.current) {
      try {
        videoRef.current.pause();
        videoRef.current.srcObject = null;
      } catch {}
    }
  }, []);

  useEffect(() => {
    if (!isOpen) {
      stopCameraStream();
      return;
    }

    let isActive = true;
    let isDisposed = false;
    completedRef.current = false;
    actualScoreRef.current = 0;
    holdMsRef.current = 0;
    holdSamplesRef.current = [];
    lastFrameTimeRef.current = performance.now();
    lastVideoTimeRef.current = -1;

    setLiveScore(0);
    setHoldMs(0);
    setFaceDetected(false);
    setIsInitializing(true);
    setCameraError(null);
    setCompletedScore(null);

    (async () => {
      try {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          throw new Error(
            isJa
              ? 'この環境ではカメラが利用できません。'
              : 'Camera is not available in this environment.'
          );
        }

        const acquireStream = async () => {
          const s = await navigator.mediaDevices.getUserMedia({
            video: {
              width: { ideal: 640 },
              height: { ideal: 480 },
              facingMode: 'user',
            },
            audio: false,
          });
          if (!isActive || isDisposed) {
            s.getTracks().forEach((t) => {
              try {
                t.stop();
              } catch {}
            });
            return s;
          }
          streamRef.current = s;
          return s;
        };

        const [landmarker, stream] = await Promise.all([
          getLocalFaceLandmarker(),
          acquireStream(),
        ]);

        // Guard against race condition if modal closed while awaiting getUserMedia
        if (!isActive || isDisposed) {
          stopCameraStream();
          return;
        }

        const videoEl = videoRef.current;
        if (!videoEl) {
          stopCameraStream();
          return;
        }

        videoEl.srcObject = stream;
        await videoEl.play();

        if (!isActive || isDisposed) {
          stopCameraStream();
          return;
        }

        setIsInitializing(false);
        lastFrameTimeRef.current = performance.now();

        const detectLoop = () => {
          if (!isActive || completedRef.current) return;

          const now = performance.now();
          const dt = Math.min(120, Math.max(0, now - lastFrameTimeRef.current));
          lastFrameTimeRef.current = now;

          const v = videoRef.current;
          if (v && v.readyState >= 2 && v.videoWidth > 0 && v.videoHeight > 0) {
            if (v.currentTime !== lastVideoTimeRef.current) {
              lastVideoTimeRef.current = v.currentTime;
              try {
                const result = landmarker.detectForVideo(v, now);
                const categories = result.faceBlendshapes?.[0]?.categories;
                const landmarks = result.faceLandmarks?.[0];

                if (categories && categories.length > 0) {
                  let smileL = 0;
                  let smileR = 0;

                  for (const c of categories) {
                    if (c.categoryName === 'mouthSmileLeft') smileL = c.score;
                    else if (c.categoryName === 'mouthSmileRight') smileR = c.score;
                  }

                  // Actual unscaled raw smile score directly from model (0 - 100)
                  const rawPct = Math.min(100, Math.max(0, ((smileL + smileR) / 2) * 100));
                  const roundedScore = Math.round(rawPct);
                  actualScoreRef.current = roundedScore;

                  setFaceDetected(true);
                  setLiveScore(roundedScore);

                  if (canvasRef.current) {
                    drawFaceSkeleton(
                      canvasRef.current,
                      landmarks,
                      v.videoWidth,
                      v.videoHeight,
                      roundedScore >= SMILE_THRESHOLD
                    );
                  }
                } else {
                  actualScoreRef.current = 0;
                  setFaceDetected(false);
                  setLiveScore(0);
                  if (canvasRef.current) {
                    drawFaceSkeleton(canvasRef.current, undefined, v.videoWidth, v.videoHeight, false);
                  }
                }
              } catch (e) {
                console.warn('Face detection frame notice:', e);
              }
            }

            const currentRounded = actualScoreRef.current;

            if (currentRounded >= SMILE_THRESHOLD) {
              holdSamplesRef.current.push(currentRounded);
              holdMsRef.current = Math.min(HOLD_DURATION_MS, holdMsRef.current + dt);
            } else {
              // Smooth decay so a single blink doesn't instantly reset progress to 0
              holdMsRef.current = Math.max(0, holdMsRef.current - dt * 1.4);
              if (holdMsRef.current === 0) {
                holdSamplesRef.current = [];
              }
            }

            setHoldMs(holdMsRef.current);

            if (holdMsRef.current >= HOLD_DURATION_MS && !completedRef.current) {
              completedRef.current = true;
              const samples = holdSamplesRef.current;
              const avg =
                samples.length > 0
                  ? Math.round(samples.reduce((acc, s) => acc + s, 0) / samples.length)
                  : currentRounded;
              const finalScore = Math.min(100, Math.max(SMILE_THRESHOLD, avg));

              setCompletedScore(finalScore);
              stopCameraStream();

              setTimeout(() => {
                if (!isActive) return;
                onCompleteRef.current({
                  score: finalScore,
                  skipped: false,
                });
              }, 650);
              return;
            }
          }

          rafRef.current = requestAnimationFrame(detectLoop);
        };

        rafRef.current = requestAnimationFrame(detectLoop);
      } catch (err: any) {
        isDisposed = true;
        stopCameraStream();
        if (!isActive) return;
        setIsInitializing(false);
        const msg = isJa
          ? 'カメラを起動できませんでした（外部モニター接続中またはカメラ権限がオフの可能性があります）。下のボタンからスキップして進めます。'
          : 'Could not access the camera. You can still proceed using the Skip button below.';
        setCameraError(msg);
        console.warn('Smile camera notice:', err);
      }
    })();

    return () => {
      isActive = false;
      isDisposed = true;
      stopCameraStream();
    };
  }, [isOpen, isJa, stopCameraStream]);

  if (!isOpen) return null;

  const holdPct = Math.min(100, Math.round((holdMs / HOLD_DURATION_MS) * 100));
  const remainingSec = Math.max(0, (HOLD_DURATION_MS - holdMs) / 1000).toFixed(1);
  const isQualifying = liveScore >= SMILE_THRESHOLD && faceDetected;

  const handleSkipOrApplyCurrent = () => {
    if (completedRef.current) return;
    completedRef.current = true;
    stopCameraStream();
    const scoreToUse =
      mode === 'measure' && faceDetected
        ? Math.round(liveScore)
        : Math.round(defaultSkipScore);
    onComplete({
      score: scoreToUse,
      skipped: mode !== 'measure',
    });
  };

  const handleCancel = () => {
    stopCameraStream();
    onClose();
  };

  return (
    <div className={classes.overlay} onClick={handleCancel}>
      <div className={classes.modal} onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div className={classes.header}>
          <div className={classes.headerLeft}>
            <div className={classes.badge}>
              <Smile size={14} />
              <span>
                {isJa
                  ? '笑顔スコア測定（リアルタイム表情骨格解析）'
                  : 'Smile Score Check (Real-Time Face Mesh)'}
              </span>
            </div>
            <h2 className={classes.title}>
              {mode === 'measure'
                ? isJa
                  ? '笑顔を測定して日報のスライダーに反映しよう！'
                  : 'Measure Your Smile to Update the Report Slider!'
                : isJa
                ? '100点の笑顔を3秒キープして日報を発行しよう！'
                : 'Hold a 100-Point Smile for 3 Seconds to Publish Report!'}
            </h2>
            <p className={classes.subtitle}>
              {mode === 'measure'
                ? isJa
                  ? '70点以上の笑顔を3秒キープすると3秒間の平均点がスライダーに自動反映されます（下のボタンで現在の点数をそのまま反映することも可能です）。'
                  : 'Hold a 70+ smile for 3 seconds to auto-update the slider, or click the button below to apply your current live score.'
                : isJa
                ? '笑顔（実スコア70点以上）を3秒キープすると、3秒間の平均点で日報が自動保存・発行されます。'
                : 'Hold a smile (70+ pts) for 3 seconds to automatically save and publish your report.'}
            </p>
          </div>
          <button
            type="button"
            className={classes.closeBtn}
            onClick={handleCancel}
            title={isJa ? 'キャンセル' : 'Cancel'}
          >
            <X size={18} />
          </button>
        </div>

        <div className={classes.body}>
          {/* Camera & Live Facial Skeleton Mesh + Actual Smile Score Panel */}
          <div className={classes.cameraSection}>
            <div
              className={`${classes.videoFrame} ${
                completedScore !== null
                  ? classes.frameSuccess
                  : isQualifying
                  ? classes.frameActive
                  : ''
              }`}
            >
              <video
                ref={videoRef}
                className={classes.video}
                playsInline
                muted
              />
              <canvas
                ref={canvasRef}
                className={classes.skeletonCanvas}
              />

              {isInitializing && !cameraError && (
                <div className={classes.overlayState}>
                  <Camera size={28} className={classes.pulseIcon} />
                  <span>
                    {isJa
                      ? 'カメラとローカル表情骨格AIを準備中...'
                      : 'Preparing camera & local facial mesh AI...'}
                  </span>
                </div>
              )}

              {cameraError && (
                <div className={classes.overlayStateError}>
                  <CameraOff size={28} />
                  <span>{cameraError}</span>
                </div>
              )}

              {completedScore !== null && (
                <div className={classes.overlaySuccess}>
                  <CheckCircle2 size={44} />
                  <div className={classes.successTitle}>
                    {isJa ? 'ナイススマイル！達成！' : 'Awesome Smile!'}
                  </div>
                  <div className={classes.successScore}>
                    {mode === 'measure'
                      ? isJa
                        ? `笑顔スコア ${completedScore} 点をスライダーに反映します`
                        : `Applying smile score ${completedScore} pts to slider`
                      : isJa
                      ? `笑顔スコア ${completedScore} 点で日報を発行します`
                      : `Publishing report with smile score ${completedScore} pts`}
                  </div>
                </div>
              )}

              {/* Live HUD Overlay */}
              {!isInitializing && !cameraError && completedScore === null && (
                <div className={classes.hudTop}>
                  <div
                    className={`${classes.scorePill} ${
                      isQualifying ? classes.scorePillPass : ''
                    }`}
                  >
                    <Sparkles size={15} />
                    <span className={classes.scoreLabel}>
                      {isJa ? '実際の笑顔スコア' : 'Actual Smile Score'}
                    </span>
                    <strong className={classes.scoreNumber}>{liveScore}</strong>
                    <span className={classes.scoreUnit}>/ 100</span>
                  </div>

                  <div className={classes.statusPill}>
                    {!faceDetected ? (
                      <>
                        <Camera size={14} />
                        <span>
                          {isJa
                            ? 'カメラに顔を向けてください'
                            : 'Look at the camera'}
                        </span>
                      </>
                    ) : isQualifying ? (
                      <>
                        <Flame size={14} />
                        <span>
                          {isJa
                            ? `キープ中！あと ${remainingSec} 秒`
                            : `Hold it! ${remainingSec}s left`}
                        </span>
                      </>
                    ) : (
                      <>
                        <Smile size={14} />
                        <span>
                          {isJa
                            ? '70点以上の笑顔でカウント開始！'
                            : 'Reach 70+ pts to start countdown!'}
                        </span>
                      </>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* 3-Second Hold Progress Bar */}
            <div className={classes.progressArea}>
              <div className={classes.progressHeader}>
                <span className={classes.progressTitle}>
                  {completedScore !== null
                    ? isJa
                      ? `3秒キープ達成！（記録スコア: ${completedScore}点）`
                      : `3s Hold Complete! (Recorded: ${completedScore} pts)`
                    : isJa
                    ? `3秒スマイルキープ進捗（実スコア70点以上で進行・3秒間の平均点を記録）`
                    : `3-Second Smile Hold Progress (Actual score 70+ required)`}
                </span>
                <strong className={classes.progressPct}>{holdPct}%</strong>
              </div>
              <div className={classes.progressTrack}>
                <div
                  className={`${classes.progressFill} ${
                    isQualifying || completedScore !== null ? classes.progressFillActive : ''
                  }`}
                  style={{ width: `${holdPct}%` }}
                />
              </div>
            </div>

            <div className={classes.privacyNote}>
              <ShieldCheck size={14} />
              <span>
                {isJa
                  ? '完全ローカル処理：表情骨格と笑顔スコアはMac内部のモデルでのみ計算され、外部送信や画像保存は一切行われません。'
                  : '100% Local Processing: Facial mesh and smile scores are computed locally on your Mac.'}
              </span>
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className={classes.footer}>
          <button
            type="button"
            className={classes.cancelBtn}
            onClick={handleCancel}
          >
            {isJa ? 'キャンセル' : 'Cancel'}
          </button>

          <button
            type="button"
            className={classes.skipBtn}
            onClick={handleSkipOrApplyCurrent}
            title={
              mode === 'measure'
                ? isJa
                  ? '現在計測されている笑顔スコアをそのままスライダーに反映します'
                  : 'Apply the currently detected smile score to the slider'
                : isJa
                ? '会議中やカメラが使えない場合は、笑顔計測をスキップして日報を発行します'
                : 'Skip smile measurement and publish today’s report now'
            }
          >
            {mode === 'measure' ? <Check size={15} /> : <FastForward size={15} />}
            <span>
              {mode === 'measure'
                ? faceDetected
                  ? isJa
                    ? `現在の笑顔スコア（${liveScore}点）をスライダーに反映`
                    : `Apply Current Score (${liveScore} pts) to Slider`
                  : isJa
                  ? '測定を閉じて戻る'
                  : 'Close Measurement'
                : isJa
                ? '笑顔計測をスキップして発行'
                : 'Skip Smile Check & Publish'}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
};

interface MorningRoutineModalProps {
  task: Task | null;
  onComplete: (todayGoals: string, smileScore: number) => void;
  onCancel: () => void;
}

/**
 * その日最初のポモドーロ開始時の2ステップモーダル
 * STEP 1: 今日やること・目標の入力
 * STEP 2: 共通の SmileReportModal をそのまま開いて笑顔スコアを測定
 */
export const MorningRoutineModal: React.FC<MorningRoutineModalProps> = ({
  task,
  onComplete,
  onCancel,
}) => {
  const { language } = useTranslation();
  const isJa = language !== 'en';
  const [step, setStep] = useState<'goals' | 'smile'>('goals');
  const [goals, setGoals] = useState<string>('');

  useEffect(() => {
    if (!task) return;
    setStep('goals');
    // すでに当日の日報が存在する場合は、記載済みの「今日やること・目標」を初期値として読み込む
    api
      .getReport(getTodayLocalDateStr())
      .then((existing) => {
        if (!existing) {
          setGoals('');
          return;
        }
        const parsed = existing.body ? parseReportBody(existing.body) : null;
        setGoals(existing.autoFacts || parsed?.todayGoals || '');
      })
      .catch(() => setGoals(''));
  }, [task]);

  if (!task) return null;

  if (step === 'smile') {
    return (
      <SmileReportModal
        isOpen={true}
        mode="publish"
        onComplete={(result) => onComplete(goals, result.score)}
        onClose={onCancel}
      />
    );
  }

  return (
    <div className={classes.overlay}>
      <div
        className={classes.modal}
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
      >
        <div className={classes.header}>
          <div className={classes.headerLeft}>
            <div className={classes.badge}>
              <Target size={14} />
              <span>
                {isJa
                  ? 'STEP 1 / 2 ・ 今日の日報の目標設定'
                  : 'STEP 1 / 2 · Daily Report Goals'}
              </span>
            </div>
            <h2 className={classes.title}>
              {isJa
                ? '今日やること・目標を書きましょう'
                : "Write Today's Goals & Plan"}
            </h2>
            <p className={classes.subtitle}>
              {isJa
                ? `今日最初のポモドーロ（${task.title}）を始める前に、今日達成したい目標や予定を記入しましょう。次の画面で笑顔を記録して日報を保存します。`
                : `Before starting your first Pomodoro (${task.title}) today, write down your goals. Next, you'll record your smile to save today's report.`}
            </p>
          </div>
          <button
            type="button"
            className={classes.closeBtn}
            onClick={onCancel}
            title={isJa ? 'キャンセル' : 'Cancel'}
          >
            <X size={18} />
          </button>
        </div>

        <div className={classes.body}>
          <div className={classes.goalsSection}>
            <label className={classes.goalsLabel} htmlFor="morning-today-goals-input">
              <Target size={15} className={classes.goalsIcon} />
              <span>
                {isJa
                  ? '今日やること・目標（日報に記録されます・後から編集も可能）'
                  : "Today's Goals & Plan (Saved to today's report, editable later)"}
              </span>
            </label>
            <textarea
              id="morning-today-goals-input"
              className={classes.goalsTextarea}
              rows={5}
              autoFocus
              value={goals}
              onChange={(e) => setGoals(e.target.value)}
              placeholder={
                isJa
                  ? '例：API設計を完了させる、テストを3本書いてPRを出す、3ポモドーロ集中する...'
                  : 'e.g., Finish API design, write 3 unit tests, complete 3 Pomodoros...'
              }
            />
          </div>
        </div>

        <div className={classes.footer}>
          <button
            type="button"
            className={classes.cancelBtn}
            onClick={onCancel}
          >
            {isJa ? 'キャンセル' : 'Cancel'}
          </button>

          <button
            type="button"
            className={classes.nextBtn}
            onClick={() => setStep('smile')}
          >
            <span>
              {isJa
                ? '次へ：笑顔の記録へ進む'
                : 'Next: Record Smile'}
            </span>
            <ArrowRight size={16} />
          </button>
        </div>
      </div>
    </div>
  );
};

