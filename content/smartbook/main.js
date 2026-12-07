(() => {
  const { settings, automation, toolbar, questions, answers, doubleCredit } =
    AutoMcGraw;

  const CONFIDENCE_LEVELS = [
    "high_confidence",
    "medium_confidence",
    "low_confidence",
  ];
  const STATE_POLL_ATTEMPTS = 30;
  const STATE_POLL_MS = 500;
  const NEXT_RETRY_EVERY = 6;
  const MAX_CORRECTION_RETRIES = 1;
  const READING_TIME_MIN_SECONDS = 50;
  const READING_TIME_MAX_SECONDS = 120;
  const READING_SCROLL_INTERVAL_MS = 250;
  const READING_BUTTON_SELECTOR =
    '[data-automation-id="lr-tray_reading-button"]';
  const TO_QUESTIONS_BUTTON_SELECTOR =
    '[data-automation-id="reading-stations-button"], [data-automation-id="reading-questions-button"]';
  const MANUAL_ANSWER_HINT =
    "Please answer this question yourself, then click a confidence button and Next. Automation will resume on the next question.";

  let currentSettings = { ...settings.DEFAULTS };
  const pendingCorrections = new Map();
  const correctionRetries = new Map();

  function confidenceSelector() {
    const level = currentSettings.randomConfidence
      ? CONFIDENCE_LEVELS[Math.floor(Math.random() * CONFIDENCE_LEVELS.length)]
      : CONFIDENCE_LEVELS[0];
    return `[data-automation-id="confidence-buttons--${level}"]:not([disabled])`;
  }

  function findReadingScrollTarget() {
    const root = document.scrollingElement;
    const minWidth = Math.min(320, window.innerWidth * 0.45);
    const minHeight = Math.min(180, window.innerHeight * 0.3);
    const candidates = Array.from(document.querySelectorAll("body *")).filter(
      (element) => {
        if (
          element.clientWidth < minWidth ||
          element.clientHeight < minHeight ||
          element.scrollHeight <= element.clientHeight + 4
        ) {
          return false;
        }

        const overflowY = window.getComputedStyle(element).overflowY;
        return overflowY === "auto" || overflowY === "scroll";
      }
    );

    if (root && root.scrollHeight > root.clientHeight + 4) {
      candidates.push(root);
    }

    candidates.sort(
      (left, right) =>
        right.clientWidth * right.clientHeight -
        left.clientWidth * left.clientHeight
    );
    return candidates[0] || root;
  }

  async function readForDuration(run, seconds) {
    const durationMs = seconds * 1000;
    const startedAt = Date.now();
    let target = findReadingScrollTarget();
    let startScrollTop = target?.scrollTop || 0;

    while (true) {
      if (!target?.isConnected) {
        target = findReadingScrollTarget();
        startScrollTop = target?.scrollTop || 0;
      }

      const elapsedMs = Math.min(Date.now() - startedAt, durationMs);
      if (target) {
        const maxScrollTop = Math.max(
          0,
          target.scrollHeight - target.clientHeight
        );
        startScrollTop = Math.min(startScrollTop, maxScrollTop);
        const progress = elapsedMs / durationMs;
        target.scrollTop =
          startScrollTop + (maxScrollTop - startScrollTop) * progress;
      }

      if (elapsedMs >= durationMs) return;
      await run.delay(
        Math.min(READING_SCROLL_INTERVAL_MS, durationMs - elapsedMs)
      );
    }
  }

  function findOverviewContinueButton() {
    const button = document.querySelector(
      "awd-topic-overview-button-bar .next-button, .button-bar-wrapper .next-button"
    );
    return button?.textContent.trim().toLowerCase().includes("continue")
      ? button
      : null;
  }

  function findForcedLearningReadButton() {
    if (!document.querySelector(".forced-learning .alert-error")) return null;
    return document.querySelector(READING_BUTTON_SELECTOR);
  }

  function findToQuestionsButton() {
    return document.querySelector(TO_QUESTIONS_BUTTON_SELECTOR);
  }

  function randomReadingTimeSeconds() {
    return (
      Math.floor(
        Math.random() *
          (READING_TIME_MAX_SECONDS - READING_TIME_MIN_SECONDS + 1)
      ) + READING_TIME_MIN_SECONDS
    );
  }

  function readPageState() {
    const continueButton = findOverviewContinueButton();
    if (continueButton) return { kind: "overview", button: continueButton };

    const readButton = findForcedLearningReadButton();
    if (readButton) return { kind: "forcedLearning", button: readButton };

    const toQuestionsButton = findToQuestionsButton();
    if (toQuestionsButton) return { kind: "reading", button: toQuestionsButton };

    const container = questions.findContainer();
    if (
      container &&
      !container.querySelector(".forced-learning") &&
      questions.isAnswerable(container)
    ) {
      return { kind: "question", container };
    }

    const nextButton = document.querySelector(".next-button");
    if (nextButton) return { kind: "answered", button: nextButton };

    return { kind: "loading" };
  }

  async function waitForActionableState(run) {
    for (let attempt = 0; attempt < STATE_POLL_ATTEMPTS; attempt += 1) {
      const state = readPageState();
      if (state.kind !== "answered" && state.kind !== "loading") return state;

      if (
        state.kind === "answered" &&
        attempt % NEXT_RETRY_EVERY === NEXT_RETRY_EVERY - 1
      ) {
        state.button.click();
      }
      await run.delay(STATE_POLL_MS);
    }
    return null;
  }

  function hasMovedOn(signature) {
    let leftQuestion = false;
    return () => {
      const state = readPageState();
      if (state.kind === "overview" || state.kind === "forcedLearning") {
        return true;
      }
      if (state.kind !== "question") {
        leftQuestion = true;
        return false;
      }
      return leftQuestion || questions.signature(state.container) !== signature;
    };
  }

  async function completeForcedLearning(run, readButton) {
    const failure =
      "Couldn't get through the required reading section. Please return to the questions manually, then start automation again.";

    readButton.click();
    const toQuestionsButton = await run.waitFor(findToQuestionsButton, {
      timeout: 10000,
    });
    if (!toQuestionsButton) {
      run.stop(failure);
      return;
    }

    await readForDuration(run, randomReadingTimeSeconds());

    const currentToQuestionsButton = findToQuestionsButton();
    if (!currentToQuestionsButton) {
      run.stop(failure);
      return;
    }

    currentToQuestionsButton.click();
    const nextButton = await run.waitFor(
      () => document.querySelector(".next-button"),
      { timeout: 10000 }
    );
    if (!nextButton) {
      run.stop(failure);
      return;
    }

    nextButton.click();
    await run.delay(1000);
  }

  async function reviewQuestionReading(run, container) {
    const signature = questions.signature(container);
    const readingButton = document.querySelector(READING_BUTTON_SELECTOR);
    if (!readingButton) {
      run.stop("Couldn't find this question's Reading button.");
      return;
    }

    readingButton.click();
    const toQuestionsButton = await run.waitFor(findToQuestionsButton, {
      timeout: 10000,
    });
    if (!toQuestionsButton) {
      run.stop("Couldn't open the reading page for this question.");
      return;
    }

    const returnedQuestion = await returnToQuestion(run, signature);
    if (!returnedQuestion) {
      return;
    }

    await answerQuestion(run, returnedQuestion);
  }

  async function returnToQuestion(run, expectedSignature) {
    await readForDuration(run, randomReadingTimeSeconds());

    const toQuestionsButton = findToQuestionsButton();
    if (!toQuestionsButton) {
      run.stop("Couldn't find the To Questions button on the reading page.");
      return null;
    }
    toQuestionsButton.click();

    const question = await run.waitFor(
      () => {
        const state = readPageState();
        return state.kind === "question" &&
          (!expectedSignature ||
            questions.signature(state.container) === expectedSignature)
          ? state.container
          : null;
      },
      { timeout: 10000 }
    );
    if (!question) {
      run.stop(
        expectedSignature
          ? "Couldn't return to the same question after reading."
          : "Couldn't find a question after returning from the reading page."
      );
      return null;
    }
    return question;
  }

  async function submit(run, lines, isDone, questionKey) {
    const selector = confidenceSelector();
    const confidenceButton = await run.waitFor(
      () => document.querySelector(selector),
      { timeout: 5000 }
    );
    if (!confidenceButton) {
      await run.pauseForManualAnswer(
        "The answer was filled in, but SmartBook didn't accept it.",
        lines,
        MANUAL_ANSWER_HINT,
        isDone
      );
      return;
    }

    confidenceButton.click();
    await run.delay(1000);
    const submittedQuestion = questions.findContainer();
    if (questions.isIncorrect(submittedQuestion)) {
      const correction = questions.extractCorrection(submittedQuestion);
      const retries = correctionRetries.get(questionKey) || 0;
      if (!correction || retries >= MAX_CORRECTION_RETRIES) {
        alert(
          "SmartBook marked this answer incorrect. Review it and continue manually; automation has used its retry for this question."
        );
        await run.waitForUser(isDone);
        return;
      }

      pendingCorrections.set(questionKey, correction);
      correctionRetries.set(questionKey, retries + 1);
    } else {
      pendingCorrections.delete(questionKey);
      correctionRetries.delete(questionKey);
    }

    const nextButton = await run.waitFor(
      () => document.querySelector(".next-button"),
      { timeout: 10000 }
    );
    if (!nextButton) {
      run.stop(
        "Couldn't find SmartBook's Next button after submitting the answer."
      );
      return;
    }

    nextButton.click();
    await run.delay(1000);
  }

  async function answerQuestion(run, container) {
    const signature = questions.signature(container);
    const key = questions.questionKey(container);
    const correction = pendingCorrections.get(key) || null;
    const reply = await run.ask(questions.parse(container, correction));

    const current = questions.findContainer();
    if (
      !current ||
      questions.signature(current) !== signature ||
      !questions.isAnswerable(current)
    ) {
      console.warn(
        "[Auto-McGraw] The question changed before the answer arrived."
      );
      return;
    }

    const result = await answers.apply(current, reply?.answer);
    run.checkpoint();
    pendingCorrections.delete(key);

    const isDone = hasMovedOn(signature);
    if (!result.applied) {
      await run.pauseForManualAnswer(
        result.heading,
        result.lines,
        MANUAL_ANSWER_HINT,
        isDone
      );
      return;
    }

    if (currentSettings.doubleCreditMode) {
      await doubleCredit.submitInDuplicate(
        run,
        reply.answer,
        questions.questionKey(current)
      );
    }

    if (currentSettings.pauseBeforeSubmit) {
      await run.waitForUser(isDone);
      return;
    }

    await submit(run, result.lines, isDone, key);
  }

  async function step(run) {
    const state = await waitForActionableState(run);
    if (!state) {
      run.stop(
        "No new question appeared. If the assignment is complete you're done; otherwise go to the next question and start automation again."
      );
      return;
    }

    if (state.kind === "overview") {
      state.button.click();
      await run.delay(1000);
      return;
    }

    if (state.kind === "forcedLearning") {
      await completeForcedLearning(run, state.button);
      return;
    }

    if (state.kind === "reading") {
      const question = await returnToQuestion(run);
      if (question) await answerQuestion(run, question);
      return;
    }

    if (currentSettings.studyReadingFirst) {
      await reviewQuestionReading(run, state.container);
      return;
    }

    await answerQuestion(run, state.container);
  }

  const session = automation.create({ step, onStateChange: render });
  const bar = toolbar.create({
    variant: "smartbook",
    onToggle: toggle,
  });

  function render() {
    bar.render({
      running: session.isRunning(),
      assistantId: currentSettings.aiModel,
      doubleCredit: currentSettings.doubleCreditMode,
    });
  }

  function start() {
    if (session.isRunning()) return;
    session.start();
  }

  function toggle() {
    if (session.isRunning()) {
      session.stop();
      return;
    }

    start();
  }

  async function init() {
    render();
    toolbar.keepMounted(bar.element, (element) => {
      document.body.appendChild(element);
    });

    settings.subscribe((values) => {
      currentSettings = values;
      render();
    });
    currentSettings = await settings.load();
    render();

    const job = await doubleCredit.claim();
    if (job) await doubleCredit.answerAsDuplicate(job, confidenceSelector());
  }

  init().catch((error) => console.error("[Auto-McGraw]", error));
})();
