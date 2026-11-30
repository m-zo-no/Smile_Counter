"use strict";

const $ = (id) => document.getElementById(id);
const clamp = (value, min = 0, max = 1) =>
  Math.max(min, Math.min(max, value));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const config = {
  sampleMs: 40,
  calibrationMs: 3000,
  quietMs: 3000,
  feedbackMs: 2400,
  maxAttemptMs: 45000,

  baseScore: 50,
  maxBonus: 50,

  // 高さの差は半音単位。声の絶対的な高さでは採点しない。
  expressionMin: 2,
  expressionFull: 5.5,
  endingMin: 0.6,
  endingFull: 2.8,
  endingWindowMs: 640
};

const prompts = [
  [
    "失礼します。配布物を取りに来ました。入ってもいいですか",
    "しつれいしますはいふぶつをとりにきましたはいってもいいですか",
    "入室のお願い"
  ],
  [
    "おはようございます。今日もいい天気ですね",
    "おはようございますきょうもいいてんきですね",
    "朝のあいさつ"
  ],
  [
    "お先に失礼します。お疲れ様でした",
    "おさきにしつれいしますおつかれさまでした",
    "帰りのあいさつ"
  ],
  [
    "少し難しいです。もう一度教えていただけないでしょうか",
    "すこしむずかしいですもういちどおしえていただけないでしょうか",
    "もう一度教えてほしいとき"
  ],
  [
    "斎藤先生。出来ました。確認してください",
    "さいとうせんせいできましたかくにんしてください",
    "先生への報告"
  ]
].map(([text, kana, scene]) => ({
  text,
  scene,
  beats: kana.replace(/[ゃゅょぁぃぅぇぉゎ]/g, "").length
}));

let game = null;

function show(id) {
  for (const name of ["home", "game", "results"]) {
    $(name).hidden = name !== id;
  }
}

function banner(title, hint = "", countdown = false) {
  $("stage-title").textContent = title;
  $("stage-hint").textContent = hint;
  $("stage").classList.toggle("countdown", countdown);
}

function shuffle(items) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function quantile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = (sorted.length - 1) * p;
  const lo = Math.floor(index);
  const hi = Math.ceil(index);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (index - lo);
}

function rating(score) {
  if (score >= 90) return "とてもいいね！";
  if (score >= 75) return "いいね！";
  if (score >= 60) return "変化が出てきたね";
  return "次は抑揚と語尾を意識しよう";
}

function timeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    })
  ]).finally(() => clearTimeout(timer));
}

function tone(g, frequency, delay = 0, duration = 0.14) {
  if (g.audio?.state !== "running") return;

  const oscillator = g.audio.createOscillator();
  const gain = g.audio.createGain();
  const start = g.audio.currentTime + delay;

  oscillator.frequency.value = frequency;
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(0.065, start + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);

  oscillator.connect(gain);
  gain.connect(g.audio.destination);
  oscillator.onended = () => {
    oscillator.disconnect();
    gain.disconnect();
  };
  oscillator.start(start);
  oscillator.stop(start + duration + 0.01);
}

function confetti(count) {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

  const colors = ["#ff7097", "#ffca47", "#39b99b", "#9369e9", "#51aaf6"];
  const fragment = document.createDocumentFragment();

  for (let i = 0; i < count; i++) {
    const piece = document.createElement("i");
    piece.className = "piece";
    piece.style.left = `${Math.random() * 100}%`;
    piece.style.backgroundColor = colors[i % colors.length];
    piece.style.setProperty("--time", `${1 + Math.random() * 1.4}s`);
    piece.style.setProperty("--drift", `${Math.random() * 160 - 80}px`);
    piece.style.setProperty("--spin", `${Math.random() * 800 - 400}deg`);
    fragment.append(piece);
    setTimeout(() => piece.remove(), 2500);
  }

  $("confetti").append(fragment);
}

function stopTracks(stream) {
  stream?.getTracks().forEach((track) => track.stop());
}

function stopMic(g) {
  clearInterval(g.timer);
  const stream = g.stream;
  g.stream = null;

  g.source?.disconnect();
  g.analyser?.disconnect();
  g.silent?.disconnect();
  stopTracks(stream);

  g.source = g.analyser = g.silent = null;
  g.wave = g.corr = null;
}

function dispose() {
  const g = game;
  game = null;
  if (!g) return;

  stopMic(g);
  if (g.audio && g.audio.state !== "closed") {
    g.audio.close().catch(() => {});
  }
}

function setBusy(busy) {
  $("start").disabled = $("retry").disabled = busy;
  $("start").textContent = busy ? "マイクを準備中…" : "スタート";
  $("retry").textContent = busy ? "マイクを準備中…" : "もう一度チャレンジ";
}

function fail(g, error) {
  if (game !== g) return;

  dispose();
  show("home");
  setBusy(false);

  const messages = {
    NotAllowedError: "マイクが許可されていません。ブラウザーと端末の設定を確認してください。",
    NotFoundError: "使用できるマイクが見つかりませんでした。",
    NotReadableError: "マイクを開けませんでした。他のアプリで使用中なら閉じてください。"
  };

  $("error").textContent =
    messages[error.name] || error.message || "マイクを開始できませんでした。";
  $("error").hidden = false;
  $("error").scrollIntoView({ block: "nearest" });
}

function levelDb(g) {
  g.analyser.getFloatTimeDomainData(g.wave);
  let sum = 0;
  let energy = 0;

  for (const x of g.wave) {
    sum += x;
    energy += x * x;
  }

  const n = g.wave.length;
  const power = Math.max(0, energy / n - (sum / n) ** 2);
  return 20 * Math.log10(Math.max(0.00001, Math.sqrt(power)));
}

// 波形の繰り返し周期から高さを推定する。測れないときは null。
function pitchNote(g) {
  const { wave, corr } = g;
  const rate = g.audio.sampleRate;
  const lo = Math.max(2, Math.floor(rate / 800));
  const hi = Math.min(Math.ceil(rate / 60), wave.length >> 1);
  const length = wave.length - hi;
  let best = 0;

  for (let lag = lo; lag <= hi; lag++) {
    let xy = 0;
    let xx = 0;
    let yy = 0;

    for (let i = 0; i < length; i += 4) {
      const x = wave[i];
      const y = wave[i + lag];
      xy += x * y;
      xx += x * x;
      yy += y * y;
    }

    corr[lag] = xy / (Math.sqrt(xx * yy) + 1e-10);
    best = Math.max(best, corr[lag]);
  }

  const floor = Math.max(0.74, best * 0.9);

  for (let lag = lo + 1; lag < hi; lag++) {
    const a = corr[lag - 1];
    const b = corr[lag];
    const c = corr[lag + 1];

    if (b < floor || b <= a || b < c) continue;

    const curvature = a - 2 * b + c;
    const offset = Math.abs(curvature) > 1e-8
      ? clamp(0.5 * (a - c) / curvature, -0.5, 0.5)
      : 0;

    return 12 * Math.log2(rate / (lag + offset));
  }

  return null;
}

async function startGame() {
  if (game && game.phase !== "results") return;
  dispose();

  const g = { phase: "setup", deck: shuffle(prompts), scores: [] };
  game = g;
  $("error").hidden = true;
  $("confetti").replaceChildren();
  setBusy(true);

  try {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("HTTPSで公開したページを開いてください。");
    }

    const Audio = window.AudioContext || window.webkitAudioContext;
    if (!Audio) {
      throw new Error("このブラウザーではマイクの音を分析できません。");
    }

    // iPad向けに、クリックと同じ処理の中で両方を要求する。
    g.audio = new Audio();
    const audioReady = g.audio.resume().then(() => true, () => false);
    const micReady = navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: false
      }
    }).then((stream) => {
      if (game !== g) {
        stopTracks(stream);
        return null;
      }
      g.stream = stream;
      return stream;
    });

    const stream = await timeout(
      micReady, 25000, "マイクを取得できませんでした。許可設定を確認してください。"
    );
    if (game !== g || !stream) return;

    const ready = await timeout(
      audioReady, 5000, "音声機能を起動できませんでした。ページを開き直してください。"
    );
    if (game !== g) return;
    if (!ready || g.audio.state !== "running") {
      throw new Error("音声機能を起動できませんでした。ページを開き直してください。");
    }

    const track = stream.getAudioTracks()[0];
    if (!track || track.readyState !== "live") {
      throw new Error("使えるマイクが見つかりませんでした。");
    }

    track.addEventListener("ended", () => {
      if (game === g && g.stream === stream) {
        fail(g, new Error("マイクが切断されました。もう一度スタートしてください。"));
      }
    });

    g.analyser = g.audio.createAnalyser();
    g.analyser.fftSize = 2048;
    g.wave = new Float32Array(g.analyser.fftSize);
    g.corr = new Float32Array((g.wave.length >> 1) + 1);
    g.source = g.audio.createMediaStreamSource(stream);
    g.silent = g.audio.createGain();
    g.silent.gain.value = 0;
    g.source.connect(g.analyser);
    g.analyser.connect(g.silent);
    g.silent.connect(g.audio.destination);

    $("progress").textContent = `全 ${g.deck.length} 問`;
    $("prompt").textContent = "";
    $("prompt-content").hidden = true;
    $("controls").hidden = true;
    $("status").classList.remove("blink");
    banner("声に変化をつけて伝えよう！", "準備中は静かに待ってね。");
    show("game");
    window.scrollTo(0, 0);

    // 約3秒間、周囲の音を測って声を拾う基準を決める。
    const noise = [];
    const began = performance.now();

    while (game === g && performance.now() - began < config.calibrationMs) {
      noise.push(levelDb(g));
      await wait(60);
    }
    if (game !== g) return;

    g.threshold = clamp((quantile(noise, 0.5) ?? -65) + 9, -68, -30);

    for (const digit of ["３", "２", "１"]) {
      banner(digit, "", true);
      tone(g, 520);
      await wait(1000);
      if (game !== g) return;
    }

    tone(g, 850, 0, 0.12);
    nextRound(g, true);
  } catch (error) {
    fail(g, error);
  } finally {
    if (game === g) setBusy(false);
  }
}

function resetAttempt(r) {
  r.first = null;
  r.last = null;
  r.pending = null;
  r.active = false;
  r.pitchCount = 0;
  r.frames = [];
}

function nextRound(g, firstRound = false) {
  if (game !== g) return;
  clearInterval(g.timer);

  const index = g.scores.length;
  if (index >= g.deck.length) {
    showResults(g);
    return;
  }

  const r = { item: g.deck[index] };
  resetAttempt(r);
  g.round = r;
  g.phase = "listening";

  $("progress").textContent = `第 ${index + 1} 問 ／ ${g.deck.length} 問`;
  $("prompt").textContent = r.item.text;
  $("prompt-content").hidden = false;
  $("controls").hidden = false;
  $("status").classList.remove("blink");
  $("status").textContent = "読み終わったら、そのまま静かに待ってね。";
  $("next").textContent = index === g.deck.length - 1
    ? "結果を見る"
    : "次のお題へ";

  const hint = "声の高さに変化をつけて、最後は少し持ち上げよう。";
  banner(firstRound ? "スタート！" : r.item.scene, hint);
  $("prompt").focus({ preventScroll: true });

  if (firstRound) {
    setTimeout(() => {
      if (game === g && g.round === r && g.phase === "listening") {
        banner(r.item.scene, hint);
      }
    }, 1100);
  }

  // 開始音を読み上げとして拾わないようにする。
  const listenAfter = performance.now() + (firstRound ? 180 : 0);
  g.timer = setInterval(() => {
    if (performance.now() >= listenAfter) measure(g, r);
  }, config.sampleMs);
}

function addFrame(r, frame) {
  r.frames.push(frame);
  r.last = frame.time;
  if (frame.note !== null) r.pitchCount++;
}

function enoughVoice(r) {
  if (r.first === null || r.last === null) return false;
  const duration = r.last - r.first + config.sampleMs;

  return r.pitchCount >= 12 &&
    r.frames.length * config.sampleMs >= 450 &&
    duration >= Math.max(950, r.item.beats * 65);
}

function measure(g, r) {
  if (game !== g || g.round !== r || g.phase !== "listening") return;

  if (g.audio.state !== "running") {
    fail(g, new Error("音声機能が中断されました。もう一度スタートしてください。"));
    return;
  }

  const time = performance.now();
  const audible = levelDb(g) > g.threshold;

  if (audible) {
    const frame = { time, note: pitchNote(g) };

    // 単発の物音を除くため、連続した入力が来てから記録する。
    if (r.pending) {
      if (r.first === null) {
        r.first = r.pending.time;
        $("status").textContent = "聞いているよ。最後まで読んでね。";
      }

      addFrame(r, r.pending);
      r.pending = null;
      r.active = true;
    }

    if (r.active) addFrame(r, frame);
    else r.pending = frame;
  } else {
    r.pending = null;
    r.active = false;
  }

  if (r.first === null) return;

  const quiet = !audible && time - r.last >= config.quietMs;

  if (quiet && enoughVoice(r)) {
    finishRound(g, r, false);
  } else if (quiet || time - r.first >= config.maxAttemptMs) {
    resetAttempt(r);
    $("status").textContent =
      "声を十分に測れませんでした。もう一度読むか、ボタンで進めます。";
  }
}

function analyzeRound(r) {
  const voiced = r.frames.filter((frame) => frame.note !== null);

  // 前後の高さが近いのに、単独で大きく飛んだ値を除く。
  const pitch = voiced.filter((frame, i) => {
    const before = voiced[i - 1];
    const after = voiced[i + 1];
    if (!before || !after || after.time - before.time > 130) return true;

    return !(Math.abs(before.note - after.note) < 3 &&
      Math.abs(frame.note - before.note) > 8 &&
      Math.abs(frame.note - after.note) > 8);
  });

  const lastPitch = pitch[pitch.length - 1];

  // 語尾だけを高くしても、文全体に抑揚があると判定しない。
  const body = lastPitch
    ? pitch.filter((frame) => frame.time < lastPitch.time - config.endingWindowMs)
    : [];

  const notes = body.map((frame) => frame.note);
  const spread = notes.length >= 10
    ? quantile(notes, 0.85) - quantile(notes, 0.15)
    : null;

  const tail = lastPitch && r.last - lastPitch.time <= 300
    ? pitch.filter((frame) => lastPitch.time - frame.time <= config.endingWindowMs)
    : [];

  let rise = null;
  if (tail.length >= 6 && tail[tail.length - 1].time - tail[0].time >= 200) {
    const n = Math.max(2, Math.floor(tail.length / 3));
    const early = quantile(tail.slice(0, n).map((frame) => frame.note), 0.5);
    const late = quantile(tail.slice(-n).map((frame) => frame.note), 0.5);
    rise = late - early;
  }

  const expression = spread === null ? 0 : clamp(
    (spread - config.expressionMin) /
    (config.expressionFull - config.expressionMin)
  );

  const ending = rise === null ? 0 : clamp(
    (rise - config.endingMin) /
    (config.endingFull - config.endingMin)
  );

  // 判定材料が足りない場合は、棒読みと区別して未採点にする。
  const score = spread === null || rise === null
    ? null
    : Math.round(config.baseScore + config.maxBonus * expression * ending);

  return { score, spread, rise };
}

function finishRound(g, r, manual) {
  if (game !== g || g.round !== r || g.phase !== "listening") return;

  // 自動判定とボタン操作が重なっても、記録は一度だけ。
  g.phase = "feedback";
  clearInterval(g.timer);

  const result = enoughVoice(r)
    ? analyzeRound(r)
    : { score: null, spread: null, rise: null };

  g.scores.push({ item: r.item, ...result });

  if (manual) {
    nextRound(g);
    return;
  }

  const last = g.scores.length === g.deck.length;
  const scored = result.score !== null;

  $("status").textContent = scored
    ? `参考スコア：${result.score}点 ・ ${rating(result.score)}`
    : "未採点：抑揚または語尾の高さを十分に測れませんでした。";

  $("status").classList.toggle("blink", scored);
  banner(
    scored ? "読み終えたね！" : "読み上げを受け付けたよ",
    last ? "まもなく結果を表示します。" : "次のお題に進みます。"
  );

  if (scored) {
    tone(g, 660);
    tone(g, 880, 0.12);
    if (result.score >= 85) confetti(28);
  }

  setTimeout(() => {
    if (game === g && g.round === r && g.phase === "feedback") {
      nextRound(g);
    }
  }, config.feedbackMs);
}

function appendNote(li, text) {
  const line = document.createElement("span");
  line.className = "note";
  line.textContent = text;
  li.append(line);
}

function showResults(g) {
  stopMic(g);
  g.phase = "results";

  const scored = g.scores.filter((r) => r.score !== null);
  const average = scored.length
    ? Math.round(scored.reduce((sum, r) => sum + r.score, 0) / scored.length)
    : null;

  $("total").textContent = average === null
    ? `採点できたお題：0／${g.deck.length}問`
    : `全体の参考スコア：${average}点（${scored.length}／${g.deck.length}問）`;

  $("score-list").replaceChildren(...g.scores.map((r) => {
    const li = document.createElement("li");
    const mark = document.createElement("strong");
    mark.textContent = r.score === null
      ? "未採点"
      : `${r.score}点 ・ ${rating(r.score)}`;
    li.append(r.item.text, mark);

    if (r.score === null) {
      appendNote(li, "抑揚と語尾の両方を測れなかったため、平均には含めません。");
    }

    if (r.spread !== null) {
      appendNote(li, r.spread < config.expressionMin
        ? "抑揚：高さの変化は小さめ。伝えたい言葉を少し高く読んでみよう。"
        : "抑揚：文の途中で、声の高さに変化がありました。");
    }

    if (r.rise === null) {
      appendNote(li, "語尾：高さを測定できませんでした。最後の言葉まで声を届けよう。");
    } else if (r.rise > config.endingMin) {
      appendNote(li, "語尾：最後に声の高さが上がりました。");
    } else if (r.rise < -config.endingMin) {
      appendNote(li, "語尾：最後に声の高さが下がりました。次は少し持ち上げてみよう。");
    } else {
      appendNote(li, "語尾：高さはほぼ一定でした。最後を少し持ち上げてみよう。");
    }

    return li;
  }));

  show("results");
  $("results-title").focus();

  if (average !== null && average >= 85) confetti(75);
  [523, 659, 784].forEach((hz, i) => tone(g, hz, i * 0.13, 0.2));
}

$("start").addEventListener("click", startGame);
$("retry").addEventListener("click", startGame);

$("next").addEventListener("click", () => {
  const g = game;
  if (!g) return;

  if (g.phase === "listening") {
    finishRound(g, g.round, true);
  } else if (g.phase === "feedback") {
    nextRound(g);
  }
});

window.addEventListener("pagehide", () => {
  dispose();
  show("home");
  setBusy(false);
});
