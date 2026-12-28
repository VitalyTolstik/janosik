pub(crate) fn language(value: &str) -> &'static str {
    if value
        .split(['-', '_'])
        .next()
        .is_some_and(|lang| lang.eq_ignore_ascii_case("ru"))
    {
        "ru"
    } else {
        "en"
    }
}

pub(crate) fn system_language() -> &'static str {
    language(&sys_locale::get_locale().unwrap_or_default())
}

pub(crate) fn startup(en: &'static str, ru: &'static str) -> &'static str {
    startup_in_language(system_language(), en, ru)
}

pub(crate) fn startup_in_language(lang: &str, en: &'static str, ru: &'static str) -> &'static str {
    if language(lang) == "ru" {
        ru
    } else {
        en
    }
}

#[test]
fn selects_a_supported_language() {
    assert_eq!(language("ru-RU"), "ru");
    assert_eq!(language("RU_BY"), "ru");
    assert_eq!(language("fr-FR"), "en");
    assert_eq!(language(""), "en");
}
