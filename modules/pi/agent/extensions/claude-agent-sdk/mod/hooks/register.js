/** The model should hear only from pi. Claude Code would also tell it the
 *  account's email address, which no setting turns off. The date and where it
 *  runs are off in `settings.ts`, too, but not by anything documented. */
export const register = (on) => {
  on("prompt.context", () => ({ blocks: [] }));
  on("prompt.attachment", () => ({ text: null }));
};
