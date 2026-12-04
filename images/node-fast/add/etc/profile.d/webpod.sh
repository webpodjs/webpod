# wpm's launchers on a login shell's PATH as on the image's (images/<name>/env): /etc/profile sets
# PATH anew, without them. /root/.webpod/bin (root's $HOME, as the env's) goes before /usr/local/bin (after the node
# shim), bin-low last; each once.
_p=":$PATH:"
case $_p in
*:/root/.webpod/bin:*);;
*:/usr/local/bin:*) _p="${_p%%:/usr/local/bin:*}:/root/.webpod/bin:/usr/local/bin:${_p#*:/usr/local/bin:}";;
*) _p=":/root/.webpod/bin$_p";;
esac
case $_p in
*:/root/.webpod/bin-low:*);;
*) _p="$_p/root/.webpod/bin-low:";;
esac
_p=${_p#:}
PATH=${_p%:}
export PATH
unset _p
