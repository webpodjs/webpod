use core::fmt;

/// Linux errno values returned by workspace operations (and sent as-is in 9P `Rlerror`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(u32)]
pub enum Errno {
    EPERM = 1,
    ENOENT = 2,
    EIO = 5,
    EBADF = 9,
    EACCES = 13,
    EEXIST = 17,
    EXDEV = 18,
    ENOTDIR = 20,
    EISDIR = 21,
    EINVAL = 22,
    EFBIG = 27,
    ENOSPC = 28,
    EMLINK = 31,
    ERANGE = 34,
    ENAMETOOLONG = 36,
    ENOSYS = 38,
    ENOTEMPTY = 39,
    ELOOP = 40,
    ENODATA = 61,
    EOPNOTSUPP = 95,
    /// A store whose metadata log cannot be read, with files in it: refused as it is.
    EUCLEAN = 117,
}

impl Errno {
    pub fn code(self) -> u32 {
        self as u32
    }

    /// The symbolic name, as used by the SDK's `WebPodError.code`.
    pub fn name(self) -> &'static str {
        match self {
            Errno::EPERM => "EPERM",
            Errno::ENOENT => "ENOENT",
            Errno::EIO => "EIO",
            Errno::EBADF => "EBADF",
            Errno::EACCES => "EACCES",
            Errno::EEXIST => "EEXIST",
            Errno::EXDEV => "EXDEV",
            Errno::ENOTDIR => "ENOTDIR",
            Errno::EISDIR => "EISDIR",
            Errno::EINVAL => "EINVAL",
            Errno::EFBIG => "EFBIG",
            Errno::ENOSPC => "ENOSPC",
            Errno::EMLINK => "EMLINK",
            Errno::ERANGE => "ERANGE",
            Errno::ENAMETOOLONG => "ENAMETOOLONG",
            Errno::ENOSYS => "ENOSYS",
            Errno::ENOTEMPTY => "ENOTEMPTY",
            Errno::ELOOP => "ELOOP",
            Errno::ENODATA => "ENODATA",
            Errno::EOPNOTSUPP => "EOPNOTSUPP",
            Errno::EUCLEAN => "EUCLEAN",
        }
    }
}

impl fmt::Display for Errno {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.name())
    }
}

impl std::error::Error for Errno {}

impl From<crate::Error> for Errno {
    fn from(e: crate::Error) -> Self {
        match e {
            crate::Error::OutOfRange { .. } => Errno::EFBIG,
            crate::Error::ReadOnly => Errno::EPERM,
            crate::Error::NoSpace(_) => Errno::ENOSPC,
            _ => Errno::EIO,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::Errno;
    use crate::Error;

    #[test]
    fn backend_errors_map_to_errno() {
        assert_eq!(
            Errno::from(Error::NoSpace("QuotaExceededError: x".into())),
            Errno::ENOSPC
        );
        assert_eq!(
            Errno::from(Error::Io("NotReadableError: x".into())),
            Errno::EIO
        );
        assert_eq!(Errno::from(Error::ReadOnly), Errno::EPERM);
    }
}
