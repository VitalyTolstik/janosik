mod video;
use super::*;

#[test]
fn displays_only_a_safe_leaf_with_a_matching_suffix() {
    assert_eq!(display_name("../hello.cmd", "video/mp4"), "hello.mp4");
    assert_eq!(display_name("a\\План.PnG", "image/png"), "План.png");
    assert_eq!(display_name("NUL.txt", "text/plain"), "fileNUL.txt");
}
