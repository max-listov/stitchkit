/** Why a call failed, told apart by what the caller can do about it. */

import { swiftText } from './source';

export const runtimeErrors = swiftText(String.raw`/// A refusal the server put into words.
public struct StitchServerError: Error, Hashable, Sendable {
    /// A stable, machine-readable reason. Open: a newer server may send one this file does not name.
    public struct Code: RawRepresentable, ExpressibleByStringLiteral, CustomStringConvertible,
        Codable, Hashable, Sendable
    {
        public let rawValue: String
        public init(rawValue: String) { self.rawValue = rawValue }
        public init(stringLiteral value: String) { rawValue = value }
        public var description: String { rawValue }
    }

    /// The HTTP status; nil when the refusal arrived inside an open stream.
    public let status: Int?
    public let code: Code
    public let message: String
    /// Whether repeating the call could succeed, when the server says so.
    public let retryable: Bool?
    public let hint: String?
    public let details: StitchJSON?
    /// The \`x-request-id\` of the response.
    public let requestId: String?

    public init(
        status: Int? = nil, code: Code, message: String? = nil, retryable: Bool? = nil,
        hint: String? = nil, details: StitchJSON? = nil, requestId: String? = nil
    ) {
        self.status = status
        self.code = code
        self.message = message ?? code.rawValue
        self.retryable = retryable
        self.hint = hint
        self.details = details
        self.requestId = requestId
    }
}

public enum StitchClientError: Error, Sendable {
    /// The call was not sent: its values do not make a request.
    case invalidRequest(String)
    /// No connection was made and nothing of the call was sent.
    case unreachable(String)
    /// The connection ended before the whole answer arrived. The server may have acted on the call.
    case interrupted(String)
    case timedOut(after: TimeInterval)
    case server(StitchServerError)
    /// A refusal without the contract's error body, from a proxy for example.
    case http(status: Int)
    /// The answer does not match the contract. \`path\` names the field, as in \`sessions[3].name\`.
    case undecodable(operation: String, path: String, reason: String)
}

extension StitchClientError: LocalizedError {
    public var errorDescription: String? {
        switch self {
        case .invalidRequest(let reason): return "Invalid request: \(reason)"
        case .unreachable(let reason): return "Could not connect: \(reason)"
        case .interrupted(let reason): return "The connection was interrupted: \(reason)"
        case .timedOut(let seconds): return "No answer within \(seconds) s"
        case .server(let error): return error.message
        case .http(let status): return "HTTP \(status)"
        case .undecodable(let operation, let path, let reason):
            return "\(operation): unexpected answer\(path.isEmpty ? "" : " at \(path)"): \(reason)"
        }
    }
}

struct StitchErrorBody: Decodable {
    let code: String
    let message: String?
    let retryable: Bool?
    let hint: String?
    let details: StitchJSON?

    func error(status: Int?, requestId: String?) -> StitchClientError {
        .server(StitchServerError(
            status: status, code: .init(rawValue: code), message: message, retryable: retryable,
            hint: hint, details: details, requestId: requestId
        ))
    }
}

struct StitchErrorEnvelope: Decodable {
    let error: StitchErrorBody
}

extension StitchClientError {
    /// \`frame\` is the key of the protocol's own envelope, which is no part of the answer.
    static func undecodable(
        _ operation: String, _ error: any Error, frame: String? = nil
    ) -> Self {
        let context: DecodingError.Context
        switch error {
        case DecodingError.typeMismatch(_, let found), DecodingError.valueNotFound(_, let found),
            DecodingError.dataCorrupted(let found):
            context = found
        case DecodingError.keyNotFound(let key, let found):
            context = .init(
                codingPath: found.codingPath + [key], debugDescription: "the field is missing")
        default:
            return .undecodable(operation: operation, path: "", reason: String(describing: error))
        }
        var path = ""
        for (depth, key) in context.codingPath.enumerated() {
            if depth == 0, key.stringValue == frame { continue }
            if let index = key.intValue {
                path += "[\(index)]"
            } else {
                path += path.isEmpty ? key.stringValue : ".\(key.stringValue)"
            }
        }
        return .undecodable(operation: operation, path: path, reason: context.debugDescription)
    }
}
`);
