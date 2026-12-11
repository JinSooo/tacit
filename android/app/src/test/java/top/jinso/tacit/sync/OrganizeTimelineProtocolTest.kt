package top.jinso.tacit.sync

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class OrganizeTimelineProtocolTest {
    // The envelope was already authenticated before response() is called.
    private val messages = DeviceMessages("unused", DeviceEnvelope.generate(), "phone")

    @Test fun returnsAcceptedAndAlreadyOrganizingBodies() {
        for (status in listOf(200, 202)) {
            val body = JSONObject().put("request", JSONObject().put("id", "r1"))
                .put("already_organizing", status == 200).put("cooldown", JSONObject.NULL)
            assertSame(body, messages.response(ORGANIZE_TIMELINE_OP, JSONObject().put("status", status).put("body", body)))
        }
    }

    @Test fun unknownOperationAndNoPermissionHaveTheSameUnavailableResult() {
        for (status in listOf(400, 403, 404)) {
            assertThrows(OrganizeTimelineUnavailable::class.java) {
                messages.response(ORGANIZE_TIMELINE_OP, JSONObject().put("status", status))
            }
        }
    }

    @Test fun anotherOperationStillRejects202AndPreservesPermissionErrors() {
        for (status in listOf(202, 403)) {
            val error = assertThrows(DeviceStatus::class.java) {
                messages.response("timeline.catch-up", JSONObject().put("status", status))
            }
            assertEquals(status, error.status)
        }
    }
}
