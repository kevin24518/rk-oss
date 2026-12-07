// Static replacement for the Space SDK's build-time `actionFields`
// macro. The macro derived HTML input attributes from each action's zod
// request schema; the values below are transcribed from those schemas in
// server/src/actions.ts (min/max/maxLength/pattern), covering every
// FIELDS.<action>.<field> the app spreads onto an input.

type FieldAttrs = Record<string, string | number | boolean>;

const numberRange = (min: number, max: number): FieldAttrs => ({
  type: "number",
  min,
  max,
  step: 1,
  inputMode: "numeric",
});

const FIELDS = {
  updatePaperSession: {
    scoreZonghe: numberRange(0, 75),
    scoreAnli: numberRange(0, 75),
    scoreLunwen: numberRange(0, 75),
  },
  setExamDate: {
    date: { pattern: "\\d{4}-\\d{2}-\\d{2}", required: true },
  },
  addStudyLog: {
    minutes: { ...numberRange(5, 720), required: true },
    note: { maxLength: 300 },
  },
  addResource: {
    title: { maxLength: 120, required: true },
    url: { maxLength: 1000, type: "url" },
    note: { maxLength: 300 },
  },
  addMaterial: {
    title: { maxLength: 120, required: true },
    background: { maxLength: 2000 },
    techStack: { maxLength: 500 },
    points: { maxLength: 2000 },
    score: numberRange(0, 75),
  },
  uploadPaperFile: {
    title: { maxLength: 160, required: true },
    note: { maxLength: 500 },
  },
};

export function actionFields<T>(): typeof FIELDS {
  void (0 as unknown as T);
  return FIELDS;
}
