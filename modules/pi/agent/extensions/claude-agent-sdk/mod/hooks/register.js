/** The model should hear only from pi. Claude Code would also tell it the
 *  account's email address, which no setting turns off, the date and where it
 *  runs. */
export const register = (on) => {
  on("prompt.context", () => ({ blocks: [] }));
  on("prompt.attachment", () => ({ text: null }));
};
