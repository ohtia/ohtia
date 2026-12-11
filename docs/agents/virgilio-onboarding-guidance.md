---
type: Specification
title: Bounded Onboarding guidance
description: The preview, version-bound transfer and reply contract for explicit Virgilio guidance during thesis Onboarding.
---

# Bounded Onboarding guidance

## Authority and context

The researcher opens the Onboarding request in the selected Virgilio conversation of a setup-confirmed thesis and enters a question. The local preview shows the question, selected facts from the saved profile, the confirmed thesis language, the Onboarding stage, review and focus references, and the exact selected conversation messages. It identifies excluded material. Only Confirm and send admits the task. Leaving the conversation or cancelling invalidates the preview. The request has its own question field alongside the ordinary composer.

The context uses Onboarding intent version 1 and the queue, connection, work and timeout policy of `direct_guidance` version 6. The bounded port carries a question of at most 4 KiB UTF-8. The encoded context block has a 16 KiB UTF-8 limit and carries zero to eight explicitly selected profile facts with their saved attribution. An unset profile permits a question with zero facts. The context includes the profile revision, Onboarding stage decision and its availability, the latest review reference and the chosen focus with its input references. An explicit selection can include the decision of a current review or the action of a current focus. Free-text review conditions and focus wording are omitted because they can expose unselected facts.

The existing 256 KiB and 500-item input budget includes the question and the context block. The remaining budget takes the most recent whole researcher and completed Virgilio messages from the current conversation segment and preserves their order. The bounded application port limits each preview to 128 message references. Partials, messages outside that segment, unselected facts, Project Memory, private notes, manuscripts and other artifact bodies are excluded. An artifact reference identifies provenance without granting access to its body.

## Admission and dispatch

Confirmation binds the preview to the active selection, approved payload and current inference route. The utility records the researcher message, the exact input references and permitted context, and the operation receipt in one transaction. An Onboarding request waits for an active or waiting reply in its conversation to finish or be stopped. An ordinary message also waits for any active or waiting Onboarding request. This preserves the waiting slot for an unsent attempt that must return to it. A blocked Onboarding request with changed inputs can be replaced by a freshly approved request or a new ordinary message. Once a receipt is recorded, reconciling that request returns the same message identity. The dispatch transaction compares the relevant project and conversation versions, current account and model, and the original scoped inputs before issuing the permit. After a retryable permit refusal or restart the same checks apply. Changed scope requires a fresh preview and confirmation. The stored question and earlier decisions remain available. The attempt transfer manifest identifies the Onboarding instruction version and references the admitted context by its task ID without duplicating the context text.

The qualification route verifies the exact intent against the checked provider within its authorized budget. Installed use requires route evidence for the Onboarding intent. Use the time and inactivity measurement procedure in [EPIC-003](../epics/EPIC-003-research-agents/epic.md#spec-003-004-operation-policies), and [ADR-0052](../adr/adr-0052-current-provider-dispatch-authorization.md) for the release of each permit.

## Replies and proposed adjustments

Virgilio replies in the confirmed thesis language and can ask one useful clarifying question, describe a feasible next action or suggest tentative research angles that the supplied context supports. The reply states its coverage and never claims to have searched or examined unavailable sources. The single allowed tool can propose a focus action or wording for the topic, approach, discipline or current point of work. Each adjustment includes its grounds and relevant unknowns, and each text value is bounded to 2 KiB UTF-8. The proposal keeps its producer attempt and the admitted inputs and omissions. The existing researcher profile and focus commands own adoption.

Completion checks the exact approved research context and commits a valid proposal with the reply outcome. Connection availability and account changes govern subsequent sends. A valid result from an already authorized attempt can complete when the bound research context is still current. Invalid or unsolicited tools, including memory updates, plan changes, consultations and handoffs, cannot commit effects through this intent. Incomplete and obsolete results retain their actual outcome and any saved partial text. Replies and proposals do not confirm a profile, choose a focus or advance a workflow stage. This boundary preserves PRIN-002, PRIN-004, PRIN-006 and PRIN-016 from the [product definition](../product-definition.md#product-principles).
