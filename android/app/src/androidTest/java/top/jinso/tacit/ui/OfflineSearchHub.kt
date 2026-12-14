package top.jinso.tacit.ui

import android.content.Context
import org.bouncycastle.crypto.hpke.HPKE
import org.json.JSONArray
import org.json.JSONObject
import top.jinso.tacit.data.Keys
import top.jinso.tacit.data.Vault
import top.jinso.tacit.sync.*
import java.io.Closeable
import java.time.Instant
import java.util.concurrent.CopyOnWriteArrayList

/** A device-local peer for verify-device.py. Closing its socket leaves the phone network and pairing intact. */
internal class OfflineSearchHub(private val clock: TimelineClock) : Closeable {
    private val hub = DeviceEnvelope.generate()
    private val phone = DeviceEnvelope.generate()
    private val phoneKey = DeviceEnvelope.public(phone).base64url()
    private val hubKey = DeviceEnvelope.public(hub).base64url()
    private val hubId = "a".repeat(26)
    private val device = "android-bbbbbbbb"
    private var server = listen(0)
    val questions = CopyOnWriteArrayList<String>()
    val uploads = CopyOnWriteArrayList<JSONObject>()
    @Volatile var revision = 1

    fun pair(context: Context, vault: Vault) {
        val invite = Invitation(hubId, "Test computer", hubKey, ByteArray(16).base64url(),
            listOf(server.origin), Instant.now().plusSeconds(300))
        val client = DeviceClient(hubKey, phone, { deviceHttp(server.origin, it) })
        val paired = pairDevice(invite, phone, "Test phone", client::send)
        val secret = DeviceEnvelope.secret(phone)
        val wrapped = try { Keys(context).wrapDeviceKey(secret, phoneKey) } finally { secret.fill(0) }
        vault.pairSyncConnection(JSONObject().put("hub", hubId).put("device", paired.id).put("role", paired.role)
            .put("hubKey", hubKey).put("public", phoneKey).put("private", wrapped.base64url())
            .put("addresses", JSONArray(invite.addresses)).put("last", server.origin))
    }

    override fun close() = server.close()
    fun restart() { server = listen(server.port) }

    private fun listen(port: Int) = LoopbackServer(port) { path, body, output ->
        if (path == "/v1/device/hello") {
            output.reply(JSONObject().put("v", 1).put("hub_id", hubId).toString().toByteArray())
        } else {
            check(path == "/v1/device")
            val wire = JSONObject(body)
            val pairing = wire.isNull("device")
            val request = JSONObject(DeviceEnvelope.open(wire, DeviceEnvelope.REQUEST_INFO,
                if (pairing) "" else device, hub, if (pairing) null else phoneKey))
            val op = request.getString("op")
            check(pairing == (op == "pair"))
            val response = JSONObject().put("status", 200).put("body", handle(op, request.getJSONObject("body")))
            val hpke = HPKE(HPKE.mode_auth, HPKE.kem_X25519_SHA256, HPKE.kdf_HKDF_SHA256, HPKE.aead_AES_GCM128)
            val (ct, enc) = hpke.seal(phone.public, DeviceEnvelope.RESPONSE_INFO.toByteArray(),
                request.getString("nonce").toByteArray(), response.toString().toByteArray(), null, null, hub)
            output.reply(JSONObject().put("v", 1).put("enc", enc.base64url()).put("ct", ct.base64url()).toString().toByteArray())
        }
    }

    private fun handle(op: String, body: JSONObject): JSONObject = when (op) {
        "pair" -> {
            check(body.getString("device_pk") == phoneKey)
            JSONObject().put("hub_id", hubId).put("device_id", device).put("role", "view")
        }
        "relay" -> JSONObject().put("role", "view")
        "projection.pull" -> {
            val item = JSONObject().put("id", "segment").put("t_start", clock.now.toString())
                .put("title", if (revision == 1) "松林展览旧场馆" else "松林展览新场馆")
                .put("record_ids", JSONArray().put("desktop")).put("sources", JSONArray().put("manual.note"))
            val data = JSONObject().put("detail", JSONObject().put("items", JSONArray().put(item)))
            val change = JSONObject().put("seq", revision).put("kind", "day").put("op", "upsert")
                .put("id", clock.today.toString()).put("data", data)
            JSONObject().put("epoch", 1).put("cursor", revision).put("more", false).put("reset", false)
                .put("changes", JSONArray().apply { if (body.getInt("cursor") < revision) put(change) })
        }
        "projection.ack" -> JSONObject().put("ok", true)
        "ask" -> {
            questions += body.getString("question")
            val answer = "电脑回执第${questions.size}次"
            val evidence = JSONObject().put("n", 1).put("source", "manual.note").put("t_start", clock.now.toString())
                .put("record_id", "desktop").put("version_id", "desktop").put("title", "松林展览").put("quote", answer)
            JSONObject().put("status", "answered").put("queries", JSONArray()).put("evidence", JSONArray().put(evidence))
                .put("sentences", JSONArray().put(JSONObject().put("text", answer).put("cites", JSONArray().put(1))))
        }
        "sync" -> JSONObject("""{"cursor":0,"more":false,"changes":[]}""")
        "audio.sync" -> JSONObject().put("delete_conversations", JSONArray())
        "audio.sync.ack" -> JSONObject().put("acknowledged", true)
        // No segment deletion is pending on this computer.
        "audio.cut.pull" -> JSONObject().put("head", body.optLong("after")).put("more", false)
        "ingest" -> {
            val batch = body.getJSONArray("records").objects()
            uploads.addAll(batch)
            JSONObject().put("accepted", batch.size).put("duplicates", 0).put("rejected", JSONArray())
        }
        "conversations", OPERATION_CAPABILITIES -> JSONObject()
        "conversations.put" -> JSONObject("""{"saved":[],"stale":[]}""")
        PUBLISH_OPERATIONS -> JSONObject().put("accepted", body.getJSONArray("events").length())
            .put("gaps", body.optJSONArray("gaps")?.length() ?: 0)
        else -> error("Unexpected operation $op")
    }
}
