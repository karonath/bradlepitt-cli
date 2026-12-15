---
name: diagnostic-connecteurs
description: >-
  Exécuter un diagnostic non destructif (lecture seule) des connecteurs MCP, API
  et modèles LLM visibles dans le mode actif, puis persister un rapport daté dans
  le coffre mémoire.
scope: common
tier: tier0_autonomous
---

# Diagnostic des connecteurs & moteurs — Procédure standard

## Quand lancer le diagnostic
- Ne relance **pas** le diagnostic à chaque conversation.
- Exécute-le uniquement :
  1. À la première utilisation (aucun rapport présent dans `memory/diagnostics/`),
  2. Quand l'utilisateur le demande explicitement,
  3. Quand un connecteur ou un modèle échoue de façon inattendue,
  4. Si le dernier rapport date de **plus de 30 jours** (signale-le d'abord).

## Principes stricts
- **Zéro supposition** : l'état déclaré par l'utilisateur ou une ancienne config ne prouve jamais qu'un connecteur fonctionne.
- **Lecture seule uniquement** : un test non sensible par connecteur actif. Aucune écriture, suppression, envoi ou modification.
- **Zéro secret exposé** : ne demande ni n'affiche jamais de mot de passe, clé API ou token.
- **Respect du mode verrouillé** : ne tente jamais d'interroger un connecteur ou un modèle interdit par le mode de la conversation (`PRO` vs `PERSO`). Indique-le simplement comme `🔒 Bloqué par le mode`.

## Procédure
1. Inventorie les **providers LLM** configurés pour le mode actif (disponibilité, modèle primaire, chaîne de fallback).
2. Inventorie chaque **connecteur MCP et API** visible dans le périmètre autorisé :
   - Type (`MCP Stdio`, `MCP Streamable HTTP`, `API REST`)
   - Scope (`common`, `pro`, `perso`)
   - Droits déclarés (`lecture seule` vs `lecture + écriture`)
3. Exécute **1 opération de lecture non sensible** sur chaque connecteur activé et note le résultat réel (succès, latence ou erreur exacte).
4. Enregistre le rapport daté dans `memory/diagnostics/latest.md` (du coffre du mode actif) et archive l'historique si besoin.

## Format du rapport (concis et exploitable)
```markdown
# Diagnostic — BradLePiTt (<MODE>)
Date : YYYY-MM-DD HH:MM

## Moteurs LLM (mode <MODE>)
| Provider | Modèle | Rôle | Statut |
|---|---|---|---|

## Connecteurs MCP & API
| Connecteur | Type | Scope | Test lecture | Résultat réel |
|---|---|---|---|---|

## Synthèse
- **Opérationnel :** ...
- **Partiellement opérationnel :** ...
- **Non disponible / à configurer :** ...
- **Bloqué par la politique du mode :** ...

## Prochaine action concrète
<Uniquement les actions nécessaires pour lever un vrai blocage, puis retour à la tâche réelle.>
```
