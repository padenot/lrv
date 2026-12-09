use std::path::PathBuf;

/// The skill for agents that start lrv and apply the finished review.
pub const EMBEDDED_SKILL: &str = include_str!("../skills/lrv/SKILL.md");
/// The skill for agents working in a running review.
pub const EMBEDDED_AGENT_SKILL: &str = include_str!("../skills/lrv-agent/SKILL.md");

/// The skills lrv installs, by directory name.
const SKILLS: [(&str, &str); 2] = [("lrv", EMBEDDED_SKILL), ("lrv-agent", EMBEDDED_AGENT_SKILL)];

/// Where each skill is installed, with the content it should have.
pub fn skill_install_paths() -> Vec<(PathBuf, &'static str)> {
    let Some(home) = dirs::home_dir() else {
        return Vec::new();
    };

    [
        home.join(".claude").join("skills"),
        home.join(".codex").join("skills"),
        home.join(".agents").join("skills"),
    ]
    .into_iter()
    .flat_map(|skills| {
        SKILLS
            .iter()
            .map(move |(name, content)| (skills.join(name).join("SKILL.md"), *content))
    })
    .collect()
}

pub fn all_skills_installed() -> bool {
    let paths = skill_install_paths();
    !paths.is_empty()
        && paths.into_iter().all(|(path, content)| {
            std::fs::read_to_string(path).is_ok_and(|installed| installed == content)
        })
}
