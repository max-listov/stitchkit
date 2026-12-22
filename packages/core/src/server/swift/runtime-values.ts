/** What every generated client starts with: open JSON values, open enums and the decoding of both. */

import { swiftText } from './source';

export const runtimeValues =
  swiftText(String.raw`/// Any JSON value: what the contract leaves open, and what a newer server added.
public enum StitchJSON: Codable, Hashable, Sendable {
    case null
    case bool(Bool)
    /// A whole number, exact up to 64 bits.
    case integer(Int64)
    case number(Double)
    case string(String)
    case array([StitchJSON])
    case object([String: StitchJSON])

    public init(from decoder: any Decoder) throws {
        let value = try decoder.singleValueContainer()
        if value.decodeNil() {
            self = .null
        } else if let string = try? value.decode(String.self) {
            self = .string(string)
        } else if let bool = try? value.decode(Bool.self) {
            self = .bool(bool)
        } else if let integer = try? value.decode(Int64.self) {
            self = .integer(integer)
        } else if let number = try? value.decode(Double.self) {
            self = .number(number)
        } else if let array = try? value.decode([StitchJSON].self) {
            self = .array(array)
        } else {
            self = .object(try value.decode([String: StitchJSON].self))
        }
    }

    public func encode(to encoder: any Encoder) throws {
        var value = encoder.singleValueContainer()
        switch self {
        case .null: try value.encodeNil()
        case .bool(let bool): try value.encode(bool)
        case .integer(let integer): try value.encode(integer)
        case .number(let number): try value.encode(number)
        case .string(let string): try value.encode(string)
        case .array(let array): try value.encode(array)
        case .object(let object): try value.encode(object)
        }
    }

    /// The field of an object; nil for an absent one and for any other value.
    public subscript(_ key: String) -> StitchJSON? {
        guard case .object(let object) = self else { return nil }
        return object[key]
    }

    public var stringValue: String? {
        guard case .string(let string) = self else { return nil }
        return string
    }
}

/// A string enum that keeps a value it does not know instead of refusing the whole response.
public protocol StitchOpenEnum: RawRepresentable, CaseIterable, Codable, Hashable, Sendable
where RawValue == String {
    init(rawValue: String)
}

extension StitchOpenEnum {
    public init(from decoder: any Decoder) throws {
        self.init(rawValue: try decoder.singleValueContainer().decode(String.self))
    }

    public func encode(to encoder: any Encoder) throws {
        var value = encoder.singleValueContainer()
        try value.encode(rawValue)
    }
}

struct StitchKey: CodingKey {
    let stringValue: String
    var intValue: Int? { nil }
    init(stringValue: String) { self.stringValue = stringValue }
    init?(intValue: Int) { nil }
}

/// The parts of a value that tell the variants of a union apart.
struct StitchVariant {
    enum Kind { case string, number, boolean, array, object }

    private let decoder: any Decoder
    private let fields: KeyedDecodingContainer<StitchKey>?

    init(_ decoder: any Decoder) {
        self.decoder = decoder
        fields = try? decoder.container(keyedBy: StitchKey.self)
    }

    func has(_ key: String) -> Bool {
        fields?.contains(StitchKey(stringValue: key)) ?? false
    }

    func tag(_ key: String, _ accepted: [StitchJSON], orAbsent: Bool = false) -> Bool {
        guard let fields else { return false }
        guard has(key) else { return orAbsent }
        guard let value = try? fields.decode(StitchJSON.self, forKey: StitchKey(stringValue: key))
        else { return false }
        return accepted.contains(value)
    }

    /// Whether the value itself is one of the literals.
    func equals(_ accepted: [StitchJSON]) -> Bool {
        guard let value = try? decoder.singleValueContainer().decode(StitchJSON.self) else { return false }
        return accepted.contains(value)
    }

    func \`is\`(_ kind: Kind) -> Bool {
        switch kind {
        case .object: return fields != nil
        case .array: return (try? decoder.unkeyedContainer()) != nil
        case .string: return (try? decoder.singleValueContainer().decode(String.self)) != nil
        case .number: return (try? decoder.singleValueContainer().decode(Double.self)) != nil
        case .boolean: return (try? decoder.singleValueContainer().decode(Bool.self)) != nil
        }
    }
}

extension KeyedDecodingContainer {
    /// nil only when the key is absent: an explicit null reaches the field's own type.
    func stitchPresent<Value: Decodable>(_ type: Value.Type, _ key: Key) throws -> Value? {
        contains(key) ? try decode(type, forKey: key) : nil
    }

    /// A literal is a promise of the contract: another value is another answer.
    func stitchPromise(_ held: Bool, _ key: Key, _ literal: String) throws {
        guard !held else { return }
        throw DecodingError.dataCorruptedError(
            forKey: key, in: self, debugDescription: "expected \(literal)")
    }
}

extension Date {
    /// Read a \`date-time\` of the contract. The field stays a string, so nothing of it is lost.
    public init?(stitch text: String) {
        let format = ISO8601DateFormatter()
        format.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = format.date(from: text) {
            self = date
            return
        }
        format.formatOptions = [.withInternetDateTime]
        guard let date = format.date(from: text) else { return nil }
        self = date
    }
}
`);
