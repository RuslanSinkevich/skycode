// The system prompt defines checklist syntax; reminders only describe current state.
const reminder = "Keep the full task_progress checklist current. Mark only verified steps complete."
const initial = "Now in ACT MODE. For multi-step work, include the checklist in the next tool that accepts task_progress."
const recommended = "For a multi-step task, create a concise task_progress checklist in the next suitable tool call."
const planModeReminder = "Plan mode: include an implementation checklist if useful; do not implement."
const apiRequestCount = "{{apiRequestCount}} requests without task_progress. If work has several remaining steps, add a checklist."
const completed = "All {{totalItems}} items are complete. Finish if the requested task is verified; otherwise update only the remaining authorized work."
const short = {
	progress: "Task progress: {{done}}/{{total}} done. Update the full checklist when using a tool that accepts task_progress.",
	userEdited: "The user edited the checklist ({{done}}/{{total}} done). Review and continue:\n{{list}}",
	allDone: "All {{total}} items are done. Report the result if verified; otherwise track only remaining authorized work.",
	noList: recommended,
	noListLate: "{{count}} requests without task_progress. Add a checklist if the remaining work has several steps.",
	plan: planModeReminder,
	switched: initial,
}
export const FocusChainPrompts = { short, initial, reminder, recommended, planModeReminder, completed, apiRequestCount }
