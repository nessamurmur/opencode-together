function draftText(raw) {
  return raw.replace(/(?![\n\t])\p{Cc}/gu, "").trim()
}

/**
 * Sends what is in the field and clears it at once, so text typed while the send is pending is a new draft.
 * A failed send puts the text back only if nothing new was typed. Resolves to the error, or undefined on success.
 * The host limits a message to 2,000 characters, counted as Unicode code points, so the field has no length limit.
 */
async function submitDraft(field, say, saved) {
  const raw = field.value
  const text = draftText(raw)
  if (text === "") return undefined
  field.value = ""
  try {
    await say(text)
    saved?.drafts.update((values) => {
      if (values[saved.key] === raw) delete values[saved.key]
    })
    return undefined
  } catch (error) {
    if (field.value === "") field.value = raw
    return error ?? new Error("Could not send")
  }
}

/** What to tell the person when a send fails. */
function problemText(error) {
  if (error?.type === "not_member") return "You were dropped from the room. Try again in a moment."
  if (error?.type === "invalid_text") return "Messages can have 1 to 2,000 characters."
  return "Could not send that message."
}

export { draftText, problemText, submitDraft }
