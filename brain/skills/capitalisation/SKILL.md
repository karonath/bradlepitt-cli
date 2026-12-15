---
name: capitalisation
description: >-
  Proposer, valider et enregistrer de façon structurée des connaissances durables
  (dossiers actifs, décisions, préférences validées, méthodes de travail) dans
  le coffre mémoire Markdown du mode actif (PRO ou PERSO).
scope: common
tier: tier1_batch_approval
---

# Capitalisation — Mémoire durable, transparente et validée

## Règles impératives
1. **Jamais de promesse vide** : ne dis jamais « je m'en souviendrai » si aucune écriture dans le coffre mémoire actif n'est prévue et validée.
2. **Ne pas généraliser une correction ponctuelle** : distingue toujours un ajustement de circonstance d'une préférence durable ou d'une règle permanente.
3. **Étanchéité absolue** :
   - Mode `PRO` → écriture uniquement dans le coffre `PRO` (`vault-pro/memory/`).
   - Mode `PERSO` → écriture uniquement dans le coffre `PERSO` (`vault-perso/memory/`).
   - **Jamais** de donnée `PRO` dans le dépôt générique ni dans le coffre `PERSO`.
4. **Catégorisation obligatoire** : classe chaque information avant proposition :
   - `fait_organisation` (contexte vérifié, organisation, offre, dossier actif)
   - `decision` (arbitrage acté avec date et contexte)
   - `methode_travail` (façon de faire validée par l'utilisateur)
   - `preference_deduite` (simple hypothèse — à confirmer explicitement, jamais enregistrée sans accord)

## Workflow en 3 temps
1. **Détecter** un élément durable utile pour les prochaines sessions (nouveau projet, décision clé, changement de contexte, règle récurrente, élément obsolète repéré dans la mémoire).
2. **Proposer la fiche courte** à l'utilisateur :
   - Fichier cible (`active-projects.md`, `decisions.md`, `preferences.md`, ou `profile.md`)
   - Catégorie (`fait_organisation` / `decision` / `methode_travail`)
   - Diff exact à ajouter, modifier ou archiver
   - Date (`YYYY-MM-DD`) et source
3. **Enregistrer uniquement après validation explicite**, puis confirmer l'écriture réelle.

## Format d'entrée standard
```markdown
### [YYYY-MM-DD] <Titre concis>
- **Catégorie :** fait_organisation | decision | methode_travail
- **Statut :** actif | obsolète | à_revérifier
- **Détail :** <2-4 lignes factuelles et exploitables>
- **Source :** <échange du YYYY-MM-DD / document / lien>
```
