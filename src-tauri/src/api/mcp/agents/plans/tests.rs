use super::*;
use std::sync::Arc;

#[test]
fn retained_commands_are_connection_and_board_scoped_and_unicode_pages_reassemble() {
    let owner = Arc::<Connection>::default();
    let item = json!({"commandId":"command","action":{"type":"UPDATE_CARD","description":"💡\n".repeat(12_000)}});
    let data = json!({"boardId":"board","planHash":"a".repeat(64),"plan":{"commands":[item]}});
    let id = cache::put(&owner, "board", &data, Some("client-run")).unwrap();
    let (stored, key) = cache::find(&owner, "board", &id).unwrap();
    assert_eq!(key.as_deref(), Some("client-run"));
    assert_eq!(stored, data);
    assert!(cache::find(&owner, "other", &id).is_err());
    assert!(cache::find(&Arc::default(), "board", &id).is_err());
    let mut args = json!({"previewId":id,"section":"commands","response_format":"json"});
    let mut joined = String::new();
    loop {
        let reply = section(&data, &args).unwrap();
        let page = &reply["structuredContent"];
        assert_eq!(page["itemOffset"], joined.encode_utf16().count());
        joined.push_str(page["itemJson"].as_str().unwrap());
        if page["nextItemOffset"].is_null() {
            assert!(page["nextOffset"].is_null());
            break;
        }
        assert_eq!(page["nextOffset"], 0);
        args["itemOffset"] = page["nextItemOffset"].clone();
    }
    assert_eq!(serde_json::from_str::<Value>(&joined).unwrap(), item);
    args["offset"] = json!(2);
    assert!(section(&data, &args).is_err());
}
