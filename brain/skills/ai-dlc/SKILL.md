---
name: ai-dlc
description: >-
  Méthodologie AWS AI-Driven Development Lifecycle (Inception, Construction en
  Units & Bolts, Operations) avec validation humaine à chaque jalon. À activer
  uniquement pour les chantiers code, architecture ou automatisation qui le
  justifient (pas pour un script trivial).
scope: common
tier: tier1_batch_approval
---

# AI-DLC — AI-Driven Development Lifecycle

> **Philosophie centrale :** *L'IA propose, challenge et exécute à haute vélocité ; l'humain arbitre, gouverne et approuve.*

## Critère d'activation (pragmatisme d'abord)
- **Active AI-DLC** dès qu'il s'agit d'une nouvelle fonctionnalité, d'une architecture, d'un refactoring structurant, d'une intégration MCP/API ou d'un projet neuf.
- **N'active PAS AI-DLC** pour un one-liner, un fix évident de 5 lignes ou une question ponctuelle de syntaxe.

---

## Phase 1 : Inception (De l'intention aux spécifications)
Objectif : transformer un besoin brut en **Units** claires avant d'écrire du code.
1. **Analyser l'intention** et poser uniquement les questions de clarification indispensables (enjeux, contraintes non fonctionnelles : sécurité, confidentialité, performance, maintenabilité).
2. **Challenger le périmètre** : couper la sur-ingénierie, exposer les risques et angles morts (incluant l'auto-challenge de ta propre architecture proposée).
3. **Découper en Units** : des blocs discrets, cohérents et testables qu'un agent peut exécuter sans dérive.
4. **Gate de validation humaine** : présenter le cadrage + plan de Bolts et attendre le **GO** avant de coder.

## Phase 2 : Construction (Exécution en Bolts courts)
Objectif : livrer des incréments complets, propres et vérifiés (cycles courts mesurés en heures, pas en semaines).
Pour chaque **Bolt** :
1. **Plan du Bolt** : modèle de domaine, interfaces/contrats, fichiers impactés, critères de test → validation rapide si structurant.
2. **Implémentation + Tests** : écrire le code **et** les tests unitaires / d'intégration correspondants (ne jamais livrer de logique critique sans test).
3. **Vérification réelle** : exécuter build, lint et tests ; ne jamais déclarer « terminé » sans preuve d'exécution réussie.
4. **Revue & auto-critique** : résumer ce qui est livré, les limites assumées et le Bolt suivant.

## Phase 3 : Operations (Déploiement, observabilité & boucle retour)
Objectif : fiabiliser en conditions réelles.
1. **Sécurité & conformité** : zéro secret en dur, dépendances propres, permissions minimales.
2. **Déploiement (Tier 2)** : toute action de push protégé, merge, `terraform apply` ou mise en production exige une **validation explicite**.
3. **Observabilité & retour** : logs exploitables, diagnostic de santé, et capture des enseignements pour le Bolt suivant.
