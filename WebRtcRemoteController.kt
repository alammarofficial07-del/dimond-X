package com.example.webrtc

import android.content.Context
import android.util.Log
import com.example.core.model.ControlActionType
import com.example.core.model.RemoteControlPacket
import com.example.core.model.SupportSession
import com.example.core.model.WebRtcTelemetry
import com.example.core.prefs.TurnConfig
import com.example.data.signaling.RemoteSignalingRepository
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import org.json.JSONObject
import org.webrtc.DataChannel
import org.webrtc.EglBase
import org.webrtc.IceCandidate
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpReceiver
import org.webrtc.SessionDescription
import org.webrtc.SurfaceViewRenderer
import org.webrtc.VideoTrack
import java.nio.ByteBuffer
import java.util.UUID

class WebRtcRemoteController(
    private val context: Context,
    private val signalingRepo: RemoteSignalingRepository
) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    val eglBase: EglBase = EglBase.create()
    private var peerConnectionFactory: PeerConnectionFactory? = null
    private var peerConnection: PeerConnection? = null
    private var controlDataChannel: DataChannel? = null
    private var remoteVideoTrack: VideoTrack? = null
    private var attachedRenderer: SurfaceViewRenderer? = null

    private var iceObserverJob: Job? = null
    private var statsJob: Job? = null
    private var autoRestartJob: Job? = null

    private var currentSessionId: String = ""
    private var currentClientDeviceId: String = ""
    private var currentSessionToken: String = ""
    private var currentTurnConfig: TurnConfig = TurnConfig()
    private var lastAppliedOfferSdp: String? = null
    private var iceRestartCount = 0

    private val _telemetry = MutableStateFlow(WebRtcTelemetry())
    val telemetry: StateFlow<WebRtcTelemetry> = _telemetry.asStateFlow()

    private val _feedbackMessages = MutableSharedFlow<String>(extraBufferCapacity = 8)
    val feedbackMessages = _feedbackMessages.asSharedFlow()

    private var prevBytesReceived = 0L
    private var prevStatsTimestampMs = 0L

    fun startOrUpdateForSession(session: SupportSession, turnConfig: TurnConfig) {
        if (session.id != currentSessionId) {
            resetConnection()
            currentSessionId = session.id
            currentClientDeviceId = session.clientDeviceId
            currentSessionToken = session.sessionToken
            currentTurnConfig = turnConfig
            initPeerConnection(turnConfig)
            observeClientIceCandidates(session.id)
            startStatsPolling()
        }

        val offerSdp = session.offerSdp
        if (!offerSdp.isNullOrBlank() && offerSdp != lastAppliedOfferSdp) {
            lastAppliedOfferSdp = offerSdp
            applyOfferAndSendAnswer(offerSdp)
        }
    }

    fun attachRenderer(renderer: SurfaceViewRenderer) {
        attachedRenderer = renderer
        remoteVideoTrack?.addSink(renderer)
    }

    fun detachRenderer(renderer: SurfaceViewRenderer) {
        if (attachedRenderer === renderer) {
            remoteVideoTrack?.removeSink(renderer)
            attachedRenderer = null
        }
    }

    fun updateVideoDimensions(width: Int, height: Int, rotation: Int) {
        _telemetry.value = _telemetry.value.copy(
            videoWidth = width,
            videoHeight = height,
            videoRotation = rotation
        )
    }

    private fun initPeerConnection(turnConfig: TurnConfig) {
        val factory = WebRtcConfig.createPeerConnectionFactory(context.applicationContext, eglBase)
        peerConnectionFactory = factory

        val rtcConfig = WebRtcConfig.buildRtcConfiguration(turnConfig)
        peerConnection = factory.createPeerConnection(rtcConfig, object : PeerConnection.Observer {
            override fun onIceCandidate(candidate: IceCandidate?) {
                candidate ?: return
                signalingRepo.queueIceCandidate(
                    sessionId = currentSessionId,
                    peerDeviceId = currentClientDeviceId,
                    senderRole = "controller",
                    sdpMid = candidate.sdpMid ?: "0",
                    sdpMLineIndex = candidate.sdpMLineIndex,
                    candidate = candidate.sdp
                )
            }

            override fun onIceConnectionChange(newState: PeerConnection.IceConnectionState?) {
                val stateName = newState?.name ?: "UNKNOWN"
                val quality = when (newState) {
                    PeerConnection.IceConnectionState.CONNECTED,
                    PeerConnection.IceConnectionState.COMPLETED -> {
                        autoRestartJob?.cancel()
                        "excellent"
                    }
                    PeerConnection.IceConnectionState.CHECKING -> "connecting"
                    PeerConnection.IceConnectionState.DISCONNECTED -> {
                        scheduleAutoIceRestartIfStillBroken()
                        "poor"
                    }
                    PeerConnection.IceConnectionState.FAILED -> {
                        scheduleAutoIceRestartIfStillBroken(immediate = true)
                        "disconnected"
                    }
                    else -> _telemetry.value.connectionQuality
                }
                _telemetry.value = _telemetry.value.copy(
                    iceState = stateName,
                    connectionQuality = quality
                )
            }

            override fun onDataChannel(dc: DataChannel?) {
                dc ?: return
                controlDataChannel = dc
                dc.registerObserver(object : DataChannel.Observer {
                    override fun onBufferedAmountChange(previousAmount: Long) {}
                    override fun onStateChange() {
                        _telemetry.value = _telemetry.value.copy(
                            dataChannelOpen = dc.state() == DataChannel.State.OPEN
                        )
                    }

                    override fun onMessage(buffer: DataChannel.Buffer?) {
                        buffer ?: return
                        val bytes = ByteArray(buffer.data.remaining())
                        buffer.data.get(bytes)
                        handleIncomingControlFeedback(String(bytes, Charsets.UTF_8))
                    }
                })
            }

            override fun onAddTrack(receiver: RtpReceiver?, streams: Array<out MediaStream>?) {
                val track = receiver?.track() as? VideoTrack ?: return
                scope.launch {
                    remoteVideoTrack = track
                    attachedRenderer?.let { track.addSink(it) }
                }
            }

            override fun onSignalingChange(state: PeerConnection.SignalingState?) {}
            override fun onIceConnectionReceivingChange(receiving: Boolean) {}
            override fun onIceGatheringChange(state: PeerConnection.IceGatheringState?) {}
            override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>?) {}
            override fun onAddStream(stream: MediaStream?) {}
            override fun onRemoveStream(stream: MediaStream?) {}
            override fun onRenegotiationNeeded() {}
        })
    }

    private fun scheduleAutoIceRestartIfStillBroken(immediate: Boolean = false) {
        if (currentSessionId.isBlank() || iceRestartCount >= 3) return
        if (autoRestartJob?.isActive == true) return
        autoRestartJob = scope.launch {
            if (!immediate) delay(3000L)
            val currentIce = _telemetry.value.iceState
            if (currentIce in setOf("DISCONNECTED", "FAILED") && currentSessionId.isNotBlank()) {
                iceRestartCount += 1
                _telemetry.value = _telemetry.value.copy(iceRestartCount = iceRestartCount)
                _feedbackMessages.tryEmit("Network hiccup detected. Requesting WebRTC ICE restart (#$iceRestartCount)...")
                signalingRepo.requestIceRestart(currentSessionId)
            }
        }
    }

    private fun applyOfferAndSendAnswer(offerSdp: String) {
        val pc = peerConnection ?: return
        val remoteOffer = SessionDescription(SessionDescription.Type.OFFER, offerSdp)
        pc.setRemoteDescription(object : SimpleSdpObserver() {
            override fun onSetSuccess() {
                pc.createAnswer(object : SimpleSdpObserver() {
                    override fun onCreateSuccess(sdp: SessionDescription?) {
                        sdp ?: return
                        pc.setLocalDescription(object : SimpleSdpObserver() {
                            override fun onSetSuccess() {
                                scope.launch {
                                    signalingRepo.publishAnswer(currentSessionId, sdp.description)
                                }
                            }
                        }, sdp)
                    }
                }, WebRtcConfig.defaultSdpConstraints())
            }

            override fun onSetFailure(error: String?) {
                Log.e(TAG, "Controller failed setting remote offer: $error")
                _feedbackMessages.tryEmit("WebRTC negotiation failed: ${error ?: "Unknown SDP error"}")
            }
        }, remoteOffer)
    }

    private fun observeClientIceCandidates(sessionId: String) {
        iceObserverJob?.cancel()
        iceObserverJob = scope.launch {
            signalingRepo.incomingIceCandidates.collect { item ->
                if (item.sessionId == sessionId && item.senderRole == "client") {
                    peerConnection?.addIceCandidate(
                        IceCandidate(item.sdpMid, item.sdpMLineIndex, item.candidate)
                    )
                }
            }
        }
    }

    private fun handleIncomingControlFeedback(rawJson: String) {
        try {
            val obj = JSONObject(rawJson)
            when (obj.optString("kind")) {
                "ack" -> {
                    val restricted = obj.optBoolean("restricted", false)
                    val message = obj.optString("message")
                    if (restricted && message.isNotBlank()) {
                        _feedbackMessages.tryEmit(message)
                    }
                }
                "screen_info" -> {
                    val w = obj.optInt("width", 0)
                    val h = obj.optInt("height", 0)
                    val rot = obj.optInt("rotation", 0)
                    if (w > 0 && h > 0) {
                        _telemetry.value = _telemetry.value.copy(
                            videoWidth = w,
                            videoHeight = h,
                            videoRotation = rot
                        )
                    }
                }
            }
        } catch (_: Exception) {}
    }

    fun sendControlCommand(
        actionType: ControlActionType,
        x1: Float = 0.5f,
        y1: Float = 0.5f,
        x2: Float = 0.5f,
        y2: Float = 0.5f,
        durationMs: Long = 50L,
        payload: String? = null
    ) {
        if (currentSessionId.isBlank() || currentSessionToken.isBlank()) return
        val cmdId = UUID.randomUUID().toString()
        val packet = RemoteControlPacket(
            commandId = cmdId,
            sessionToken = currentSessionToken,
            actionType = actionType,
            x1 = x1,
            y1 = y1,
            x2 = x2,
            y2 = y2,
            durationMs = durationMs,
            payload = payload
        )

        val dc = controlDataChannel
        if (dc != null && dc.state() == DataChannel.State.OPEN) {
            val bytes = packet.toJsonString().toByteArray(Charsets.UTF_8)
            val sent = dc.send(DataChannel.Buffer(ByteBuffer.wrap(bytes), false))
            if (sent) return
        }

        // E2EE internet relay fallback if DataChannel is temporarily closed/negotiating
        scope.launch {
            signalingRepo.sendFallbackCommand(
                sessionId = currentSessionId,
                peerDeviceId = currentClientDeviceId,
                sessionToken = currentSessionToken,
                actionType = actionType,
                x1 = x1,
                y1 = y1,
                x2 = x2,
                y2 = y2,
                durationMs = durationMs,
                payloadText = payload
            )
        }
    }

    fun reconnect(session: SupportSession) {
        scope.launch {
            iceRestartCount += 1
            _telemetry.value = _telemetry.value.copy(iceRestartCount = iceRestartCount)
            signalingRepo.requestIceRestart(session.id)
            _feedbackMessages.tryEmit("Requesting WebRTC ICE restart over internet relay...")
        }
    }

    private fun startStatsPolling() {
        statsJob?.cancel()
        statsJob = scope.launch {
            while (isActive) {
                delay(1500L)
                val pc = peerConnection ?: continue
                pc.getStats { report ->
                    var bytesNow = 0L
                    var fpsNow = 0
                    var rttNow = 0
                    report.statsMap.values.forEach { stats ->
                        if (stats.type == "inbound-rtp" && stats.members["kind"] == "video") {
                            bytesNow = (stats.members["bytesReceived"] as? Number)?.toLong() ?: 0L
                            fpsNow = (stats.members["framesPerSecond"] as? Number)?.toInt() ?: 0
                        }
                        if (stats.type == "candidate-pair" && stats.members["state"] == "succeeded") {
                            val rttSec = (stats.members["currentRoundTripTime"] as? Number)?.toDouble() ?: 0.0
                            rttNow = (rttSec * 1000.0).toInt()
                        }
                    }
                    val nowMs = System.currentTimeMillis()
                    val kbps = if (prevStatsTimestampMs > 0L && nowMs > prevStatsTimestampMs && bytesNow >= prevBytesReceived) {
                        val deltaBits = (bytesNow - prevBytesReceived) * 8.0
                        val deltaSec = (nowMs - prevStatsTimestampMs) / 1000.0
                        (deltaBits / deltaSec / 1000.0).toInt()
                    } else {
                        _telemetry.value.bitrateKbps
                    }
                    prevBytesReceived = bytesNow
                    prevStatsTimestampMs = nowMs

                    val quality = when {
                        _telemetry.value.iceState == "FAILED" -> "disconnected"
                        rttNow in 1..90 -> "excellent"
                        rttNow in 91..220 -> "good"
                        rttNow > 220 -> "fair"
                        else -> _telemetry.value.connectionQuality
                    }
                    _telemetry.value = _telemetry.value.copy(
                        bitrateKbps = kbps,
                        fps = fpsNow,
                        rttMs = rttNow,
                        connectionQuality = quality
                    )
                }
            }
        }
    }

    fun resetConnection() {
        iceObserverJob?.cancel()
        statsJob?.cancel()
        autoRestartJob?.cancel()
        lastAppliedOfferSdp = null
        iceRestartCount = 0
        prevBytesReceived = 0L
        prevStatsTimestampMs = 0L

        attachedRenderer?.let { renderer ->
            remoteVideoTrack?.removeSink(renderer)
        }
        remoteVideoTrack = null

        try {
            controlDataChannel?.unregisterObserver()
            controlDataChannel?.close()
            controlDataChannel?.dispose()
        } catch (_: Exception) {}
        controlDataChannel = null

        try {
            peerConnection?.close()
            peerConnection?.dispose()
        } catch (_: Exception) {}
        peerConnection = null

        try {
            peerConnectionFactory?.dispose()
        } catch (_: Exception) {}
        peerConnectionFactory = null

        currentSessionId = ""
        _telemetry.value = WebRtcTelemetry()
    }

    fun dispose() {
        resetConnection()
        try {
            eglBase.release()
        } catch (_: Exception) {}
        scope.cancel()
    }

    companion object {
        private const val TAG = "WebRtcRemoteCtrl"
    }
}
