import { Parser } from "commonmark"
import { filePath } from "./git.js"
import { workerRouting } from "./roles.js"
import { worktreeIntent } from "./worktree.js"

const fields = new Set(["Depends on", "Decisions", "Invariants", "Acceptance", "Skip"])
const lineBreaks = new Set(["softbreak", "linebreak"])

function normalize(text) {
  return text.replace(/\s+/g, " ").trim()
}

function nodeText(node) {
  const walker = node.walker()
  let text = ""
  for (let event; (event = walker.next());) {
    if (!event.entering) continue
    const { type, literal } = event.node
    if (type === "text" || type === "code") text += literal
    else if (type === "softbreak" || type === "linebreak") text += "\n"
    else if (type === "item") text += "\n"
  }
  return text.trim()
}

function headings(doc, lines) {
  const found = []
  for (let node = doc.firstChild; node; node = node.next) {
    if (node.type !== "heading") continue
    found.push({
      level: node.level,
      text: nodeText(node),
      startLine: node.sourcepos[0][0] - 1,
      endLine: node.sourcepos[1][0] - 1,
    })
  }
  return found
}

function sectionBounds(all, lines) {
  const sections = new Map()
  for (let i = 0; i < all.length; i++) {
    const heading = all[i]
    if (heading.level !== 2) continue
    if (sections.has(heading.text)) throw new Error(`Duplicate RFC section: ${heading.text}`)
    let end = lines.length
    for (let j = i + 1; j < all.length; j++) {
      if (all[j].level <= 2) {
        end = all[j].startLine
        break
      }
    }
    sections.set(heading.text, { start: heading.endLine + 1, end, heading })
  }
  return sections
}

function parseDefinitions(doc, lines, sections, name, pattern) {
  const section = sections.get(name)
  if (!section) return new Map()
  const entries = []
  const visit = (node, top = false) => {
    for (let child = node.firstChild; child; child = child.next) {
      if (child.type === "list") {
        for (let item = child.firstChild; item; item = item.next) {
          const line = (item.sourcepos?.[0]?.[0] ?? 1) - 1
          if (line >= section.start && line < section.end) {
            const match = pattern.exec(nodeText(item))
            if (match) entries.push({ number: Number(match[1]), text: match[2], raw: nodeText(item) })
          }
        }
      } else if (child.type === "paragraph") {
        const line = (child.sourcepos?.[0]?.[0] ?? 1) - 1
        if (line >= section.start && line < section.end) {
          const match = pattern.exec(nodeText(child))
          if (match) entries.push({ number: Number(match[1]), text: match[2], raw: nodeText(child) })
        }
      } else if (!top && child.type !== "heading") {
        // Nested containers stay inside the section; headings separate sections.
        visit(child)
      }
    }
  }
  visit(doc, true)
  const map = new Map()
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]
    if (entry.number !== i + 1) throw new Error(`${name} IDs must be consecutive from 1`)
    if (map.has(entry.number)) throw new Error(`Duplicate ${name} ID: ${entry.number}`)
    map.set(String(entry.number), entry)
  }
  return map
}

function stepMetadata(doc, start, end, number) {
  const metadata = new Map()
  for (let node = doc.firstChild; node; node = node.next) {
    if (node.type !== "paragraph") continue
    const line = node.sourcepos[0][0] - 1
    if (line < start || line >= end) continue
    for (let label = node.firstChild; label; label = label.next) {
      if (label.type !== "strong" || (label.prev && !lineBreaks.has(label.prev.type))) continue
      const text = nodeText(label)
      const field = text.slice(0, -1)
      if (!text.endsWith(":") || !fields.has(field)) continue
      if (metadata.has(field)) throw new Error(`S${number}: duplicate ${field}`)
      const value = label.next
      if (value?.type !== "text" || !value.literal.trim() || (value.next && !lineBreaks.has(value.next.type))) {
        throw new Error(`S${number}: expected a plain value for ${field}`)
      }
      metadata.set(field, value.literal.trim())
    }
  }
  return metadata
}

function scopeItemPath(item) {
  const paragraph = item.firstChild
  const path = paragraph?.firstChild
  const note = path?.next
  if (paragraph?.type === "paragraph" && !paragraph.next && path?.type === "code" &&
      note?.type === "text" && !note.next && /^[ \t]+\([^\r\n]*\)[ \t]*$/.test(note.literal)) {
    return path.literal
  }
  const raw = nodeText(item)
  return /^`[^`]+`$/.test(raw) ? raw.slice(1, -1) : raw
}

function parseSteps(doc, lines, all, sections) {
  const section = sections.get("Execution plan")
  if (!section) return []
  const steps = []
  const stepHeadings = all.filter(h => h.level === 3 && h.startLine >= section.start && h.startLine < section.end &&
    /^S[1-9]\d*\./.test(h.text))
  for (let i = 0; i < stepHeadings.length; i++) {
    const heading = stepHeadings[i]
    const match = /^S([1-9]\d*)\.\s*(.*)$/.exec(heading.text)
    if (!match) throw new Error(`Invalid RFC step heading: ${heading.text}`)
    const number = Number(match[1])
    if (number !== i + 1) {
      if (steps.some(step => step.number === number)) throw new Error(`Duplicate RFC step: S${number}`)
      throw new Error("RFC steps must be numbered consecutively from S1")
    }
    let endLine = lines.length
    for (const next of all) {
      if (next.startLine <= heading.startLine) continue
      if (next.level <= 3) { endLine = next.startLine; break }
    }
    const block = lines.slice(heading.startLine, endLine).join("\n").trimEnd()
    const firstSub = all.find(h => h.startLine > heading.startLine && h.startLine < endLine && h.level >= 4)
    const metadataEnd = firstSub ? firstSub.startLine : endLine
    const metadata = stepMetadata(doc, heading.endLine + 1, metadataEnd, number)
    if (metadata.has("Skip") && metadata.get("Skip") !== "yes") {
      throw new Error(`S${number}: Skip must be yes`)
    }
    const scopeHeading = all.find(h => h.level === 4 && h.text === "Write scope" &&
      h.startLine > heading.startLine && h.startLine < endLine)
    const scopes = []
    if (scopeHeading) {
      let scopeEnd = endLine
      for (const next of all) {
        if (next.startLine <= scopeHeading.startLine) continue
        if (next.level <= 4) { scopeEnd = next.startLine; break }
      }
      for (let node = doc.firstChild; node; node = node.next) {
        if (node.type !== "list") continue
        const line = (node.sourcepos?.[0]?.[0] ?? 1) - 1
        if (line < scopeHeading.endLine + 1 || line >= scopeEnd) continue
        for (let item = node.firstChild; item; item = item.next) {
          const raw = scopeItemPath(item)
          if (!raw) continue
          const path = filePath(raw)
          if (!scopes.includes(path)) scopes.push(path)
        }
      }
    }
    steps.push({
      id: `S${number}`, key: `s${number}`, number, title: match[2].trim(),
      startLine: heading.startLine, endLine, block, metadata, scopes,
      skipped: metadata.get("Skip") === "yes",
    })
  }
  return steps
}

export function parsePlan(markdown) {
  if (typeof markdown !== "string") throw new Error("Expected an RFC Markdown proposal")
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n")
  const doc = new Parser().parse(markdown)
  const all = headings(doc, lines)
  const sections = sectionBounds(all, lines)
  const decisions = parseDefinitions(doc, lines, sections, "Decisions", /^D([1-9]\d*)\.\s+(.+)$/s)
  const invariants = parseDefinitions(doc, lines, sections, "Invariants", /^I([1-9]\d*)\.\s+(.+)$/s)
  const acceptance = parseDefinitions(doc, lines, sections, "Acceptance criteria", /^AC([1-9]\d*)\.\s+(.+)$/s)
  const steps = parseSteps(doc, lines, all, sections)
  return { sections, decisions, invariants, acceptance, steps }
}

export function splitRevision(markdown) {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n")
  const doc = new Parser().parse(markdown)
  const all = headings(doc, lines)
  const revisions = all.filter(h => h.level === 2 && h.text === "Revision")
  if (revisions.length !== 1) {
    throw new Error("A revised RFC must contain one top-level ## Revision section after ## Delivery")
  }
  const revision = revisions[0]
  const delivery = all.find(h => h.level === 2 && h.text === "Delivery")
  if (!delivery || delivery.startLine >= revision.startLine) {
    throw new Error("A revised RFC must place ## Revision after ## Delivery")
  }
  if (all.some(h => h.level <= 2 && h.startLine > revision.startLine)) {
    throw new Error("## Revision must be the final section of a revised RFC")
  }
  const plan = lines.slice(0, revision.startLine).join("\n").trimEnd()
  const delta = lines.slice(revision.endLine + 1).join("\n").trimEnd().replace(/^(?:[ \t]*\n)+/, "")
  if (!plan.trim()) throw new Error("The revised RFC proposal is empty")
  if (!delta) throw new Error("## Revision must contain the visible delta")
  return { plan, delta }
}

function parseRefs(value, pattern, label) {
  if (value.trim().toLowerCase() === "none") return []
  const refs = []
  for (const raw of value.split(",")) {
    const ref = raw.trim()
    const match = pattern.exec(ref)
    if (!match) throw new Error(`Invalid ${label} reference: ${ref}`)
    if (refs.includes(ref)) throw new Error(`Duplicate ${label} reference: ${ref}`)
    refs.push(ref)
  }
  return refs
}

function validateRefs(step, index, steps, defs, skipped) {
  const dependsText = step.metadata.get("Depends on")
  const depends = dependsText === undefined ? [] : parseRefs(dependsText, /^S([1-9]\d*)$/, "dependency")
  const stepKeys = new Map(steps.map((item, i) => [item.key, i]))
  for (const ref of depends) {
    const key = ref.toLowerCase()
    if (!stepKeys.has(key)) throw new Error(`${step.id}: unknown dependency ${ref}`)
    if (stepKeys.get(key) >= index) throw new Error(`${step.id}: dependency ${ref} must point to an earlier step`)
    if (skipped.has(key)) throw new Error(`${step.id}: dependency ${ref} is skipped`)
  }
  const check = (field, prefix, map) => {
    const value = step.metadata.get(field)
    if (value === undefined) return
    const pattern = prefix === "AC" ? /^AC([1-9]\d*)$/ : new RegExp(`^${prefix}([1-9]\\d*)$`)
    for (const ref of parseRefs(value, pattern, field)) {
      const number = pattern.exec(ref)[1]
      if (!map.has(number)) throw new Error(`${step.id}: unknown ${field} reference ${ref}`)
    }
  }
  check("Decisions", "D", defs.decisions)
  check("Invariants", "I", defs.invariants)
  check("Acceptance", "AC", defs.acceptance)
}

function validateDefinitionRefs(steps, defs) {
  const referenced = (field, prefix) => {
    const result = new Set()
    for (const step of steps) {
      const value = step.metadata.get(field)
      if (value === undefined || value.trim().toLowerCase() === "none") continue
      const pattern = prefix === "AC" ? /^AC([1-9]\d*)$/ : new RegExp(`^${prefix}([1-9]\\d*)$`)
      for (const ref of parseRefs(value, pattern, field)) result.add(pattern.exec(ref)[1])
    }
    return result
  }
  const missing = (label, refs, map) => {
    for (const id of refs) if (!map.has(id)) throw new Error(`Unknown ${label} reference: ${label[0]}${id}`)
  }
  missing("Decisions", referenced("Decisions", "D"), defs.decisions)
  missing("Invariants", referenced("Invariants", "I"), defs.invariants)
  missing("Acceptance", referenced("Acceptance", "AC"), defs.acceptance)
}

export function parseExtraRepairs(delta, validSteps, completed = new Set()) {
  const lines = delta.replace(/\r\n?/g, "\n").split("\n")
  const doc = new Parser().parse(delta)
  const result = {}
  for (let block = doc.firstChild; block; block = block.next) {
    if (block.type === "paragraph" && /^Extra repairs\b/.test(nodeText(block))) {
      throw new Error("Extra repairs must be a top-level bullet")
    }
    if (block.type !== "list") continue
    for (let item = block.firstChild; item; item = item.next) {
      if (item.firstChild?.type !== "paragraph" || !/^Extra repairs\b/.test(nodeText(item.firstChild))) continue
      const line = lines[item.sourcepos[0][0] - 1].trim()
      const match = /^-\s+Extra repairs for (S[1-9]\d*|Final):\s+([1-9]\d*)$/.exec(line)
      if (!match) throw new Error(`Invalid Extra repairs line: ${line}`)
      const key = match[1] === "Final" ? "final" : match[1].toLowerCase()
      if (!validSteps.has(key)) throw new Error(`Extra repairs for unknown step: ${match[1]}`)
      if (completed.has(key)) {
        throw new Error(`Completed step ${match[1]} cannot receive extra repairs; add a corrective step`)
      }
      if (Object.hasOwn(result, key)) throw new Error(`Duplicate Extra repairs for ${match[1]}`)
      const amount = Number(match[2])
      if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error(`Invalid Extra repairs amount for ${match[1]}`)
      result[key] = amount
    }
  }
  return result
}

export function validateRevision({ oldPlan, proposal, config, completed = [], pendingOwners = [], edition = 1, existingExtras = {} }) {
  const { plan, delta } = splitRevision(proposal)
  const oldParsed = parsePlan(oldPlan)
  const newParsed = parsePlan(plan)
  const oldIntent = worktreeIntent(oldPlan)
  const newIntent = worktreeIntent(plan)
  if (JSON.stringify(oldIntent) !== JSON.stringify(newIntent)) {
    throw new Error("A revision cannot add, remove or change the approved worktree or checkout")
  }
  const oldKeys = oldParsed.steps.map(step => step.key)
  if (oldKeys.length && newParsed.steps.length < oldKeys.length) {
    throw new Error("A revision cannot drop existing RFC steps; keep their IDs and append new steps")
  }
  for (let i = 0; i < oldKeys.length; i++) {
    if (newParsed.steps[i]?.key !== oldKeys[i]) {
      throw new Error(`A revision must keep existing step IDs in order; expected ${oldParsed.steps[i].id}`)
    }
  }
  const oldById = new Map(oldParsed.steps.map(step => [step.key, step]))
  const newById = new Map(newParsed.steps.map(step => [step.key, step]))
  const completedKeys = new Set(completed.map(step => step.toLowerCase()))
  const skippedKeys = new Set(newParsed.steps.filter(step => step.skipped).map(step => step.key))
  const pendingSteps = new Set(pendingOwners.map(([, owner]) => owner.toLowerCase()))
  for (const step of newParsed.steps) {
    if (!step.skipped) continue
    if (completedKeys.has(step.key)) throw new Error(`Completed step ${step.id} cannot be marked Skip: yes`)
    if (pendingSteps.has(step.key)) throw new Error(`Step ${step.id} has pending files and cannot be marked Skip: yes`)
  }
  for (const key of completedKeys) {
    if (!/^s[1-9]\d*$/.test(key)) continue
    const oldStep = oldById.get(key)
    const newStep = newById.get(key)
    if (!newStep) throw new Error(`Completed step ${key.toUpperCase()} must remain in the revised plan`)
    if (oldStep && oldStep.block !== newStep.block) {
      throw new Error(`Completed step ${key.toUpperCase()} is immutable; add a new corrective step instead`)
    }
    if (oldStep) {
      for (const [field, prefix, defs] of [
        ["Decisions", "D", "decisions"], ["Invariants", "I", "invariants"], ["Acceptance", "AC", "acceptance"],
      ]) {
        const value = oldStep.metadata.get(field)
        if (value === undefined || value.trim().toLowerCase() === "none") continue
        const pattern = prefix === "AC" ? /^AC([1-9]\d*)$/ : new RegExp(`^${prefix}([1-9]\\d*)$`)
        for (const ref of parseRefs(value, pattern, field)) {
          const number = pattern.exec(ref)[1]
          const before = oldParsed[defs].get(number)
          const after = newParsed[defs].get(number)
          if (before && after && normalize(before.text) !== normalize(after.text)) {
            throw new Error(`Completed step ${key.toUpperCase()} references changed ${ref}; keep it as approved`)
          }
        }
      }
    }
  }
  validateDefinitionRefs(newParsed.steps, newParsed)
  newParsed.steps.forEach((step, index) => validateRefs(step, index, newParsed.steps, newParsed, skippedKeys))
  for (const [file, owner] of pendingOwners) {
    const key = owner.toLowerCase()
    if (key === "final") {
      const covered = newParsed.steps.some(step => !step.skipped && step.scopes.includes(file))
      if (!covered) throw new Error(`A revision cannot drop pending file ${file} owned by Final`)
      continue
    }
    const step = newById.get(key)
    if (!step) throw new Error(`A revision cannot drop pending step ${owner} for ${file}`)
    if (step.skipped) throw new Error(`Step ${step.id} has pending files and cannot be marked Skip: yes`)
    if (!step.scopes.includes(file)) {
      throw new Error(`A revision cannot drop pending file ${file} from ${step.id} write scope`)
    }
  }
  const routing = workerRouting(plan, config.profiles)
  const validSteps = new Set([...newParsed.steps.map(step => step.key), "final"])
  const additions = parseExtraRepairs(delta, validSteps, completedKeys)
  const extras = { ...(existingExtras ?? {}) }
  for (const [step, amount] of Object.entries(additions)) {
    const total = (Number(extras[step]) || 0) + amount
    if (!Number.isSafeInteger(total) || !Number.isSafeInteger(total + (config.maxFixRounds ?? 0))) {
      throw new Error(`Extra repairs for ${step} exceed the supported repair budget`)
    }
    extras[step] = total
  }
  return { plan, delta, routing, extras, skipped: [...skippedKeys], edition: (edition ?? 1) + 1 }
}
