import { getScenario } from '../../../app/services/data-service.js';
import { openScenarioNotes } from '../modals/scenario-notes-modal.js';
import { notifyError } from '../../../shared/notifications.js';
import { noteTargetInfo } from '../../../shared/scenario-notes.js';

export async function installFieldNotes(root, { scenarioId, kind, id, fields = {}, variantId = null } = {}) {
  if (!scenarioId || (kind !== 'scenario' && (id == null || id === ''))) return;
  const scenario = await getScenario(scenarioId);
  if (!scenario) return;
  for (const label of root.querySelectorAll('.accounts-detail-label, .grid-summary-label, .control-label, label')) {
    const name = label.textContent.trim(); const field = fields[name];
    if (!field || label.nextElementSibling?.classList.contains('field-note-button')) continue;
    const target = { kind, id: kind === 'scenario' ? null : String(id), field, ...(variantId ? { variantId } : {}) };
    const button = document.createElement('button'); button.type = 'button'; button.className = 'icon-btn field-note-button';
    button.setAttribute('aria-label', `Notes for ${name}`);
    const refresh = current => { const count = (current.notes || []).filter(note => note.target?.kind === kind &&
      (note.target.id || null) === target.id && note.target.field === field && (note.target.variantId || null) === variantId).length;
      button.textContent = count ? `✎ ${count}` : '✎'; button.title = `${name}: ${count} working notes`; };
    refresh(scenario); label.parentElement.classList.add('has-field-notes'); label.after(button);
    button.addEventListener('click', async event => { event.preventDefault(); event.stopPropagation();
      try {
        const latest = await getScenario(scenarioId);
        if (!noteTargetInfo(latest, target).exists) { notifyError('Save setup first so this item has a saved identity for its notes. Your draft has not been changed.'); return; }
        await openScenarioNotes({ scenarioId, initialTarget: target, onChanged: refresh });
      } catch (error) { notifyError(error.message); }
    });
  }
}
