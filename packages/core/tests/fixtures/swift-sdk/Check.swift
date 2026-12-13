import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

@main
struct Check {
    static func main() async throws {
        let client = StitchClient(
            baseURL: URL(string: "https://example.test/api/")!,
            authorize: { original in
                var request = original
                request.setValue("Bearer fixture", forHTTPHeaderField: "Authorization")
                return request
            },
            transport: { request in
                precondition(request.value(forHTTPHeaderField: "Authorization") == "Bearer fixture")
                let url = request.url!
                let data: Data
                switch request.httpMethod {
                case "GET":
                    precondition(url.absoluteString == "https://example.test/api/items/a%2Fb%3F%23%25?label=x%20y%2B%26&tags=a&tags=b")
                    precondition(request.httpBody == nil)
                    data = Data(#"{"title":"Sample","internal":true}"#.utf8)
                case "PATCH":
                    precondition(url.absoluteString == "https://example.test/api/items/item")
                    precondition(request.value(forHTTPHeaderField: "Content-Type") == "application/json")
                    let body = try JSONSerialization.jsonObject(with: request.httpBody!) as? [String:String]
                    precondition(body == ["title":"Changed"])
                    data = Data(#"{"ok":true}"#.utf8)
                default: fatalError("unexpected method")
                }
                return (data, HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            })
        let item = try await client.read(params: .init(id: "a/b?#%"), input: .init(label: "x y+&", tags: ["a","b"]))
        precondition(item.title == "Sample")
        let updated = try await client.update(params: .init(id: "item"), input: .init(title: "Changed"))
        precondition(updated.ok)
        do {
            _ = try await client.read(params: .init(id: ".."), input: .init(label: "denied"))
            fatalError("accepted dot segment")
        } catch StitchClientError.invalidURL {}

        let request = try await client.stateRequest()
        precondition(request.url?.absoluteString == "wss://example.test/api/updates/state")
        precondition(request.value(forHTTPHeaderField: "Authorization") == "Bearer fixture")
        let decoder = JSONDecoder()
        let frame = Data(#"{"mode":"ready","items":[{"id":7}],"note":null,"extra":null}"#.utf8)
        let state = try decoder.decode(StateSnapshot.self, from: frame)
        precondition(state.mode.rawValue == "ready" && state.items[0].id == 7)
        precondition(state.note == nil && state.label == nil)
        let encoded = try JSONSerialization.jsonObject(with: JSONEncoder().encode(state)) as? [String:Any]
        precondition(encoded?["note"] is NSNull && encoded?["extra"] is NSNull && encoded?["label"] == nil)
        for bad in [
            #"{"mode":"wrong","items":[],"note":null}"#,
            #"{"mode":"busy","items":[]}"#,
            #"{"mode":"busy","items":[],"note":null,"label":null}"#,
            #"{"mode":"busy","items":[{"id":"bad"}],"note":null}"#
        ] {
            do {
                _ = try decoder.decode(StateSnapshot.self, from: Data(bad.utf8))
                fatalError("accepted malformed frame")
            } catch is DecodingError {}
        }
        print("Swift HTTP, authorization, projection, WebSocket request, Codable and four rejected frames passed")
    }
}
