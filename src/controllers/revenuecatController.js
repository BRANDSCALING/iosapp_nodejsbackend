const { query } = require("../config/database");

const handleWebhook = async (req, res) => {
    try {
        const event = req.body.event;
        if (!event) {
            return res.status(400).send({ success: false, error: "Missing event data." });
        }

        const appUserId = event.app_user_id;
        const eventType = event.type;
        const entitlementId = "detailed_edna_profile"; // The entitlement that grants access

        console.log(`🔔 [RevenueCat] Received webhook event: ${eventType} for user: ${appUserId}`);

        // We only care about events that grant the specific entitlement
        if (event.entitlement_ids && event.entitlement_ids.includes(entitlementId)) {
            console.log(`✅ [RevenueCat] Entitlement '${entitlementId}' granted to user: ${appUserId}`);

            // NOTE: This is the £9.99 one-time "Full Detailed Report" purchase — a NON-CONSUMABLE
            // unlock, NOT a subscription. It must ONLY set full_result_purchased; it must NOT grant
            // the 'basic' subscription tier (that's sold separately on the website). Setting tier here
            // would unintentionally unlock tier-gated content the user didn't pay for. The previous
            // `UPDATE users SET tier = 'basic'` was intentionally removed for this reason.
            //
            // appUserId is the RevenueCat app user id, which the iOS app sets to the user's UPPERCASED
            // cognito id — the same value stored in user_quiz_results.user_id — so this match works.
            // UPPER() on both sides: iOS writes the sub UPPERCASED, the website will not.
            const updateQuizResult = await query(
                `UPDATE user_quiz_results SET full_result_purchased = true WHERE UPPER(user_id) = UPPER($1)`,
                [appUserId]
            );

            if (updateQuizResult.rowCount > 0) {
                console.log(`💾 [DB] user_quiz_results.full_result_purchased set for user ${appUserId}.`);
            } else {
                console.warn(`⚠️ [DB] No user_quiz_results row found for user_id ${appUserId} (report unlock not persisted).`);
            }

            // The £99 purchase carries 10 decisions (credits) on the web (GHL webhook
            // grants them); the App Store purchase must grant the same or iOS buyers
            // get the report with a zero balance. Idempotent on the RevenueCat event id.
            try {
                const credits = require('../services/di/creditService');
                const rcEventId = `rc:${event.id || `${appUserId}:${event.purchased_at_ms || ''}`}`;
                // Idempotent on the RevenueCat event id AND per account: the app now also
                // confirms the purchase directly (/api/di/edna/purchase/confirm, 23 Dec 2026),
                // so whichever path lands first grants the 10 credits and the other skips.
                const dup = await query(
                    `SELECT 1 FROM credit_grant
                     WHERE stripe_event_id = $1
                        OR (UPPER(user_id::text) = UPPER($2) AND source = 'purchase_99')
                     LIMIT 1`, [rcEventId, appUserId]);
                if (dup.rows.length === 0) {
                    await credits.grant(appUserId, 'purchase_99', 10, { stripeEventId: rcEventId });
                    console.log(`🎁 [RevenueCat] Granted 10 credits to ${appUserId}`);
                }
            } catch (grantError) {
                console.error('⚠️ [RevenueCat] Credit grant failed:', grantError.message);
            }

            // The same purchase email as a website order, for an app purchase too: one
            // ghl_outbox row the GHL purchase workflow starts from. Website orders are
            // GHL-native (W5); this event covers the App Store path only, once per account
            // (dedup), and Apple still sends its own receipt.
            const { queueGhl } = require('../services/di/notificationService');
            queueGhl({
                userId: appUserId,
                event: 'purchase.completed',
                extra: { product: 'detailed_report', source: 'app_store' },
                dedup: `purchase.completed:detailed_report:${String(appUserId).toUpperCase()}`,
            }).catch(() => {});

        } else {
            console.log(`ℹ️ [RevenueCat] Event ${eventType} did not contain the '${entitlementId}' entitlement. No action taken.`);
        }

        res.status(200).send({ success: true });
    } catch (error) {
        console.error("❌ [RevenueCat] Webhook processing error:", error);
        res.status(500).send({ success: false, error: "Webhook processing failed" });
    }
};

module.exports = { handleWebhook };
