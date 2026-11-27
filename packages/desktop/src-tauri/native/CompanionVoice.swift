import AVFoundation
import Speech

private typealias VoiceReply = @MainActor (Result<String, Error>) -> Void

private struct VoiceError: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

@MainActor
private protocol LiveVoiceTurn: AnyObject {
    func transcript() async throws -> String
    func cancel()
}

@MainActor
private final class CompanionVoice: NSObject, AVSpeechSynthesizerDelegate {
    static let shared = CompanionVoice()
    private let synthesizer = AVSpeechSynthesizer()
    private var speech: (id: String, utterance: AVSpeechUtterance, reply: VoiceReply)?
    private var recordingID: String?
    private var recorder: AVAudioRecorder?
    private var liveID: String?
    private var liveTurn: (any LiveVoiceTurn)?

    override init() {
        super.init()
        synthesizer.delegate = self
    }

    func perform(_ action: String, id: String, value: String, reply: @escaping VoiceReply) async {
        switch action {
        case "continuous":
            if #available(macOS 26, *), SpeechTranscriber.isAvailable,
               await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: "zh_CN")) != nil {
                reply(.success("true"))
            } else {
                reply(.success("false"))
            }
        case "listen-start":
            do {
                guard #available(macOS 26, *) else { throw VoiceError("此 Mac 无法使用本地语音转录") }
                guard liveID == nil, recordingID == nil else { throw VoiceError("已有语音输入进行中") }
                liveID = id
                let turn = try await StreamingVoiceTurn.prepare()
                guard liveID == id else { throw CancellationError() }
                try turn.start()
                liveTurn = turn
                reply(.success(""))
            } catch {
                cancelLive(id)
                reply(.failure(error))
            }
        case "listen-result":
            guard liveID == id, let turn = liveTurn else { return reply(.success("")) }
            do {
                let text = try await turn.transcript()
                cancelLive(id)
                reply(.success(text))
            } catch {
                cancelLive(id)
                reply(.failure(error))
            }
        case "listen-cancel":
            cancelLive(id)
            reply(.success(""))
        case "available":
            if #available(macOS 26, *), SpeechTranscriber.isAvailable,
               await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: "zh_CN")) != nil {
                reply(.success("true"))
            } else {
                reply(.success("false"))
            }
        case "start":
            do {
                try await start(id)
                reply(.success(""))
            } catch {
                cancel(id)
                reply(.failure(error))
            }
        case "finish":
            guard let file = stopRecording(id) else { return reply(.success("")) }
            defer { try? FileManager.default.removeItem(at: file) }
            do {
                guard #available(macOS 26, *) else { throw VoiceError("此 Mac 无法使用本地语音转录") }
                reply(.success(try await transcribe(file)))
            } catch {
                reply(.failure(error))
            }
        case "cancel":
            cancel(id)
            reply(.success(""))
        case "speak":
            stopSpeech()
            let utterance = AVSpeechUtterance(string: value)
            utterance.voice = AVSpeechSynthesisVoice(language: "zh-CN")
            speech = (id, utterance, reply)
            synthesizer.speak(utterance)
        case "stop":
            if speech?.id == id { stopSpeech() }
            reply(.success(""))
        case "reset":
            if let recordingID { cancel(recordingID) }
            if let liveID { cancelLive(liveID) }
            stopSpeech()
            reply(.success(""))
        default:
            reply(.failure(VoiceError("未知语音操作")))
        }
    }

    private func cancelLive(_ id: String) {
        guard liveID == id else { return }
        liveID = nil
        liveTurn?.cancel()
        liveTurn = nil
    }

    private func start(_ id: String) async throws {
        guard recordingID == nil, liveID == nil else { throw VoiceError("已有录音进行中") }
        recordingID = id
        guard await AVCaptureDevice.requestAccess(for: .audio) else {
            throw VoiceError("请在系统设置中允许焚诀使用麦克风")
        }
        guard recordingID == id else { return }
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("skoob-\(UUID().uuidString).caf")
        do {
            let recording = try AVAudioRecorder(url: file, settings: [
                AVFormatIDKey: kAudioFormatLinearPCM,
                AVSampleRateKey: 16_000,
                AVNumberOfChannelsKey: 1,
                AVLinearPCMBitDepthKey: 16
            ])
            guard recording.record() else { throw VoiceError("无法开始录音") }
            recorder = recording
        } catch {
            try? FileManager.default.removeItem(at: file)
            throw error
        }
    }

    private func stopRecording(_ id: String) -> URL? {
        guard recordingID == id else { return nil }
        recordingID = nil
        guard let recording = recorder else { return nil }
        recorder = nil
        recording.stop()
        return recording.url
    }

    private func cancel(_ id: String) {
        if let file = stopRecording(id) { try? FileManager.default.removeItem(at: file) }
    }

    private func stopSpeech() {
        let previous = speech
        speech = nil
        synthesizer.stopSpeaking(at: .immediate)
        previous?.reply(.success(""))
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        completeSpeech(ObjectIdentifier(utterance))
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        completeSpeech(ObjectIdentifier(utterance))
    }

    nonisolated private func completeSpeech(_ utteranceID: ObjectIdentifier) {
        Task { @MainActor in
            guard let speech, ObjectIdentifier(speech.utterance) == utteranceID else { return }
            self.speech = nil
            speech.reply(.success(""))
        }
    }
}

private struct VoiceEndpoint {
    private var noise = 0.003
    private var voicedTime = 0.0
    private var quietTime = 0.0
    private var speechStarted = false
    private var ended = false

    mutating func consume(_ buffer: AVAudioPCMBuffer) -> Bool {
        let count = Int(buffer.frameLength), stride = buffer.stride
        guard count > 0, !ended else { return false }
        var squares = 0.0
        if let samples = buffer.floatChannelData?[0] {
            for index in 0..<count {
                let sample = Double(samples[index * stride])
                squares += sample * sample
            }
        } else if let samples = buffer.int16ChannelData?[0] {
            for index in 0..<count {
                let sample = Double(samples[index * stride]) / 32_768
                squares += sample * sample
            }
        } else { return false }

        let volume = sqrt(squares / Double(count))
        let duration = Double(count) / buffer.format.sampleRate
        if !speechStarted {
            if volume >= max(0.009, noise * 3) {
                voicedTime += duration
                speechStarted = voicedTime >= 0.12
            } else {
                noise = 0.95 * noise + 0.05 * volume
                voicedTime = 0
            }
        } else {
            quietTime = volume < max(0.007, noise * 1.8) ? quietTime + duration : 0
            ended = quietTime >= 0.65
        }
        return ended
    }
}

@available(macOS 26, *)
@MainActor
private final class StreamingVoiceTurn: LiveVoiceTurn {
    private let engine = AVAudioEngine()
    private let analyzer: SpeechAnalyzer
    private let transcriber: SpeechTranscriber
    private let format: AVAudioFormat
    private let buffers = AsyncStream<AnalyzerInput>.makeStream(bufferingPolicy: .bufferingNewest(64))
    private var result: Task<String, Error>?
    private var audioOpen = false

    private init(transcriber: SpeechTranscriber, format: AVAudioFormat) {
        self.transcriber = transcriber
        self.format = format
        self.analyzer = SpeechAnalyzer(modules: [transcriber])
    }

    static func prepare() async throws -> StreamingVoiceTurn {
        guard await AVCaptureDevice.requestAccess(for: .audio) else {
            throw VoiceError("请在系统设置中允许焚诀使用麦克风")
        }
        guard let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: "zh_CN")) else {
            throw VoiceError("此 Mac 不支持普通话转录")
        }
        let transcriber = SpeechTranscriber(locale: locale, preset: .progressiveTranscription)
        let modules: [any SpeechModule] = [transcriber]
        if let installation = try await AssetInventory.assetInstallationRequest(supporting: modules) {
            try await installation.downloadAndInstall()
        }
        guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: modules) else {
            throw VoiceError("无法打开语音转录音频格式")
        }
        let turn = StreamingVoiceTurn(transcriber: transcriber, format: format)
        try await turn.analyzer.prepareToAnalyze(in: format)
        return turn
    }

    func start() throws {
        let input = engine.inputNode
        let inputFormat = input.outputFormat(forBus: 0)
        guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0,
              let converter = AVAudioConverter(from: inputFormat, to: format) else {
            throw VoiceError("未找到可用麦克风")
        }
        let stream = buffers.continuation
        let target = format
        var endpoint = VoiceEndpoint()
        input.installTap(onBus: 0, bufferSize: 1024, format: inputFormat) { [weak self] buffer, _ in
            let capacity = AVAudioFrameCount((Double(buffer.frameLength) * target.sampleRate / inputFormat.sampleRate).rounded(.up)) + 32
            guard let converted = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return }
            var supplied = false
            let status = converter.convert(to: converted, error: nil) { _, inputStatus in
                inputStatus.pointee = supplied ? .noDataNow : .haveData
                if supplied { return nil }
                supplied = true
                return buffer
            }
            if status != .error, converted.frameLength > 0 {
                stream.yield(AnalyzerInput(buffer: converted))
            }
            if endpoint.consume(buffer) { Task { @MainActor [weak self] in self?.stopInput() } }
        }
        audioOpen = true
        do { try engine.start() } catch { stopInput(); throw error }
        result = Task {
            defer { stopInput() }
            async let text = collectTranscript(transcriber)
            do {
                let end = try await analyzer.analyzeSequence(buffers.stream)
                if let end { try await analyzer.finalizeAndFinish(through: end) }
                else { await analyzer.cancelAndFinishNow() }
                return try await text
            } catch {
                await analyzer.cancelAndFinishNow()
                throw error
            }
        }
    }

    private func stopInput() {
        guard audioOpen else { return }
        audioOpen = false
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        buffers.continuation.finish()
    }

    func transcript() async throws -> String {
        try await result?.value ?? ""
    }

    func cancel() {
        stopInput()
        result?.cancel()
        Task { await analyzer.cancelAndFinishNow() }
    }
}

@available(macOS 26, *)
private func transcribe(_ file: URL) async throws -> String {
    guard let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: "zh_CN")) else {
        throw VoiceError("此 Mac 不支持普通话转录")
    }
    let transcriber = SpeechTranscriber(locale: locale, preset: .transcription)
    let audio = try AVAudioFile(forReading: file)
    if audio.length == 0 { return "" }
    if let installation = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
        try await installation.downloadAndInstall()
    }
    let analyzer = SpeechAnalyzer(modules: [transcriber])
    async let transcript: String = collectTranscript(transcriber)
    do {
        if let end = try await analyzer.analyzeSequence(from: audio) {
            try await analyzer.finalizeAndFinish(through: end)
        } else {
            await analyzer.cancelAndFinishNow()
        }
        return try await transcript
    } catch {
        await analyzer.cancelAndFinishNow()
        throw error
    }
}

@available(macOS 26, *)
private func collectTranscript(_ transcriber: SpeechTranscriber) async throws -> String {
    var text = ""
    for try await result in transcriber.results where result.isFinal {
        text += String(result.text.characters)
    }
    return text.trimmingCharacters(in: .whitespacesAndNewlines)
}

public typealias SkoobVoiceCallback = @convention(c) (UInt, Int32, UnsafePointer<CChar>) -> Void

@_cdecl("skoob_companion_voice")
public func skoobCompanionVoice(_ action: UnsafePointer<CChar>, _ id: UnsafePointer<CChar>, _ value: UnsafePointer<CChar>,
                               _ context: UInt, _ callback: @escaping SkoobVoiceCallback) {
    let action = String(cString: action), id = String(cString: id), value = String(cString: value)
    Task { @MainActor in
        await CompanionVoice.shared.perform(action, id: id, value: value) { result in
            switch result {
            case .success(let text): text.withCString { callback(context, 0, $0) }
            case .failure(let error): error.localizedDescription.withCString { callback(context, 1, $0) }
            }
        }
    }
}
