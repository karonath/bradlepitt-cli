---
name: skill-forge
description: >-
  Créer ou enrichir proprement un Skill (procédure / savoir-faire) ou une fiche
  Knowledge (savoir factuel daté) lorsque BradLePiTt détecte un sujet mal maîtrisé
  ou un workflow récurrent à formaliser.
scope: common
tier: tier1_batch_approval
---

# Skill Forge — Auto-extension contrôlée de BradLePiTt

## Quand déclencher ce Skill
- Tu détectes un sujet que tu ne maîtrises pas assez pour garantir le niveau d'exigence attendu.
- L'utilisateur demande de formaliser une nouvelle compétence, un processus métier ou un référentiel de connaissances.
- Un même type de tâche revient régulièrement et gagnerait à avoir une méthode reproductible.

## 1. Choisir le bon artefact (ne jamais mélanger)
- **Skill (`skills/<kebab-case>/SKILL.md`)** = **savoir-faire** : procédure étape par étape, checklist, garde-fous, formats de sortie, critères d'acceptation.
- **Knowledge (`knowledge/<domaine>/<sujet>.md`)** = **savoir factuel** : synthèse sourcée, datée, avec périmètre, limites et date de fraîcheur (`ttl_days`).

## 2. Protocole obligatoire (5 étapes)
1. **Signaler franchement le manque** : n'improvise pas. Annonce clairement ce qui manque et propose de créer/enrichir un Skill ou un Knowledge.
2. **Contrôle anti-doublon** : vérifie d'abord les Skills et fiches Knowledge existants. Privilégie l'**enrichissement** d'un artefact existant plutôt que la création d'un quasi-doublon.
3. **Classer la confidentialité (CRITIQUE)** :
   - `core` (dépôt générique `brain/skills/`) : **uniquement** si 100 % générique, zéro donnée entreprise/client/interne.
   - `vault` (coffre privé `PRO` ou `PERSO`) : **obligatoire** dès qu'il y a une méthode interne entreprise, un nom de produit/offre interne, un client, une charte ou une URL interne.
   - *En cas de doute → toujours classer en coffre privé.*
4. **Sourcing vérifié** :
   - Appuie-toi sur des sources primaires officielles (avec dates et URLs) ou sur les documents fournis par l'utilisateur.
   - Indique explicitement les zones d'ombre ou hypothèses restantes.
5. **Proposition + Validation explicite (Tier 1)** :
   - Présente le plan et le contenu proposé (avec la cible de stockage `core` vs `vault`).
   - N'écris et n'active l'artefact qu'après le **GO** de l'utilisateur.

## 3. Gabarit minimal d'une fiche Knowledge
```markdown
---
title: "<Titre court>"
domain: "<domaine>"
scope: "<pro | perso | core>"
verified_at: "YYYY-MM-DD"
ttl_days: 60
sources:
  - "<URL ou référence interne>"
---

## Synthèse opérationnelle
...

## Limites, prérequis & points de vigilance
...

## Inconnues / à vérifier
...
```

## 4. Hygiène & Péremption
Si tu consultes une fiche `knowledge/` dont `verified_at + ttl_days` est dépassé, **signale-le explicitement** avant de t'y fier et propose une mise à jour.
